// Process spawn, output collection and the activity/watchdog kill tree.
//
// MOVED VERBATIM from src/host/runner.ts (Phase 5h). Spawn semantics are
// frozen: argv quoting, detached process groups, stdin handling, the idle
// watchdog re-arm, the turn wall-clock cap, and the SIGTERM→SIGKILL escalation
// are unchanged. The only difference is that the single 170-line
// `startAgyProcess` is organised into small helpers that share one RunState.
import { spawn, type ChildProcess } from 'node:child_process'
import { WATCHDOG_GRACE_MS, IDLE_BACKGROUND_GRACE_MS } from '../../common/timeouts.ts'
import { preemptAgyAutoUpdate } from './auto-updater.ts'
import { isCmdShim, windowsQuote } from './bin.ts'
import { backgroundTasksFrom } from './idle-line.ts'
import { makeLineDecoder, consoleOutputEncoding } from './console.ts'
import { nodeScriptEnv, withAgyQuietEnv } from './env.ts'
import { touchAgyProcess, trackAgyProcess, untrackAgyProcess } from './reaper.ts'

const IS_WIN = process.platform === 'win32'

export interface RunOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  /** True when the turn's wall-clock cap (opts.maxTurnMs) fired. */
  capped: boolean
  /** True when agy root agent was idle waiting on background tasks and was terminated after grace period. */
  idleGraceTerminated?: boolean
  stdout: string
  stderrTail: string
  durationMs: number
}

export interface RunOptions {
  bin: string
  args: readonly string[]
  cwd?: string
  timeoutMs?: number
  /**
   * Hard wall-clock cap for one turn. Unlike timeoutMs (an idle watchdog the
   * activity stream re-arms), this fires once regardless of output, so a
   * self-driving loop that keeps printing cannot run unbounded (issue #92).
   * Undefined/0 disables it.
   */
  maxTurnMs?: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  onLine?: (line: string) => void
  /** stdin stays writable (auth code injection). */
  keepStdin?: boolean
  /**
   * Write this payload to stdin and close it (long-prompt transport).
   * Takes precedence over the default immediate stdin close; mutually
   * exclusive with keepStdin auth-code flows.
   */
  stdinPayload?: string
  /**
   * Let stderr activity re-arm the idle watchdog. Off by default: agy logs
   * dial-retry noise to stderr forever when offline, which used to keep a
   * dead run "active" until the 240m print-timeout. Login flows opt in —
   * a browser login is legitimately silent on stdout for minutes.
   */
  stderrKeepalive?: boolean
  /**
   * Pre-empt agy's own auto-updater before spawn (issue #49). Default true:
   * agy >= 1.4.2 spawns `--bg-updater`, whose `agy --version` grandchild
   * allocates a visible console window on Windows before any env switch can
   * apply. Refreshing `last_check.timestamp` keeps agy on its 15-minute fast
   * path so that chain never starts (see auto-updater.ts).
   */
  preemptAutoUpdate?: boolean
  /**
   * Grace before the `root agent idle; waiting …` reaper kills the tree.
   * Defaults to IDLE_BACKGROUND_GRACE_MS; tests shrink it to stay fast.
   */
  idleGraceMs?: number
  /** Register this CLI child with the idle & post-request agyReaper. */
  reaper?: boolean
  /** Override idle reap budget (ms) when `reaper` is true (0 disables idle reap). */
  idleKillMs?: number
}

export interface RunningProcess {
  child: ChildProcess
  outcome: Promise<RunOutcome>
  kill(reason: 'timeout' | 'abort' | 'quota'): void
  /**
   * Re-arm the activity watchdog, optionally on a different idle budget.
   * Long-running tools (maven/compile, issue #33) go silent on stdout while
   * they work — the adapter raises the budget when a tool step is ACTIVE and
   * restores the normal budget when the tool completes.
   */
  noteActivity(budgetMs?: number): void
  /**
   * Suspend/resume the `root agent idle` reaper. The attempt layer raises this
   * while a subagent wake-up is pending, so a legitimately idle root agent is
   * not killed after the grace window (issue #124).
   */
  exemptIdleGrace(exempt: boolean): void
}


/**
 * Windows CreateProcess caps the command line at ~32767 chars. Leave headroom
 * for env, cwd, quoting, and the rest of the argv so a long `-p` prompt does
 * not fail with spawn ENAMETOOLONG (issue #14 / #11). Above this, the prompt
 * rides agy `--input-format stream-json` on stdin instead.
 */
export const ARGV_PROMPT_LIMIT = 24_000

/** One NDJSON line for agy --input-format stream-json (verified on agy 1.2.x). */
export function buildStreamInputLine(prompt: string): string {
  return JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } }) + '\n'
}

/**
 * Remove NUL characters from text destined for a child process.
 *
 * `spawn()` rejects any argv element containing U+0000 with
 * `ERR_INVALID_ARG_VALUE: The argument 'args[N]' must be a string without null
 * bytes`, which aborts the whole turn before agy is even started. NULs reach the
 * assembled prompt through binary tool output (a tool result that quoted a
 * binary file — `.git` objects, packed refs, images, …), so every prompt that
 * can carry tool text passes through here. Other control characters are legal in
 * argv and are left untouched.
 */
export function stripNulBytes(text: string): string {
  return text.includes('\u0000') ? text.split('\u0000').join('') : text
}

/** Whether the assembled argv (including a trailing `-p <prompt>`) risks ENAMETOOLONG. */
export function shouldUsePromptStdin(argsWithPrompt: readonly string[]): boolean {
  let size = 0
  for (const a of argsWithPrompt) size += a.length + 1
  return size > ARGV_PROMPT_LIMIT
}

// Children that already have a SIGKILL escalation armed (SIGTERM sent once).
const escalating = new WeakSet<ChildProcess>()

/**
 * Kill a child AND its descendants.
 *
 * agy installs graceful-shutdown handlers; a run wedged in a dial-retry loop
 * (offline) ignores SIGTERM forever, which made the UI Stop button a no-op.
 * Every spawn in this module is `detached` on POSIX so the child leads its own
 * process group and one group signal reaches agy's helpers (task shells,
 * subagents, MCP servers) too.
 *
 * Exported for the ACP transport, which must not invent a second kill policy.
 */
export function killTree(child: ChildProcess, opts: { escalateMs?: number } = {}): void {
  if (child.pid === undefined) return
  if (IS_WIN) {
    // No Unix process groups on Windows: kill the whole tree via taskkill.
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
    } catch {
      try { child.kill() } catch { /* already gone */ }
    }
    return
  }
  const pid = child.pid
  let grouped = true
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    // Not a process-group leader (an older, non-detached spawn): signal the
    // child directly but STILL escalate — a live child that ignores SIGTERM is
    // exactly the orphan this function exists to prevent.
    grouped = false
    try {
      child.kill('SIGTERM')
    } catch {
      return
    }
  }
  if (escalating.has(child)) return
  escalating.add(child)
  const escalate = setTimeout(() => {
    if (grouped) {
      try { process.kill(-pid, 'SIGKILL') } catch { /* group already gone */ }
    }
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }, opts.escalateMs ?? 3000)
  escalate.unref?.()
  child.once('exit', () => {
    clearTimeout(escalate)
    escalating.delete(child)
  })
}

/** Mutable state for one spawned run. */
interface RunState {
  stdout: string
  stderr: string
  pending: string
  timedOut: boolean
  aborted: boolean
  capped: boolean
  settled: boolean
  idleBudgetMs: number | undefined
  watchdog: NodeJS.Timeout | null
  watchdogGraceUsed: boolean
  turnCap: NodeJS.Timeout | null
  idleGraceTimer: NodeJS.Timeout | null
  idleGraceTerminated: boolean
  /** True while agy legitimately waits for a subagent (issue #124). */
  idleGraceExempt: boolean
  /** Last observed state was the idle line; cleared by new stdout. */
  idleObserved: boolean
  /** agy's own count of background tasks it is still waiting on (issue #144). */
  idleBackgroundTasks: number | null
}

function createRunState(opts: RunOptions): RunState {
  return {
    stdout: '',
    stderr: '',
    pending: '',
    timedOut: false,
    aborted: false,
    capped: false,
    settled: false,
    idleBudgetMs: opts.timeoutMs,
    watchdog: null,
    watchdogGraceUsed: false,
    turnCap: null,
    idleGraceTimer: null,
    idleGraceTerminated: false,
    idleGraceExempt: false,
    idleObserved: false,
    idleBackgroundTasks: null,
  }
}

function spawnAgyChild(opts: RunOptions, env: NodeJS.ProcessEnv, viaCmd: boolean, isNode: boolean): ChildProcess {
  return viaCmd
    ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', [opts.bin, ...opts.args].map(windowsQuote).join(' ')], {
        cwd: opts.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsVerbatimArguments: true,
        windowsHide: true,
      })
    : isNode
      ? spawn(process.execPath, [opts.bin, ...opts.args], {
          cwd: opts.cwd,
          env: nodeScriptEnv(env),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn(opts.bin, opts.args, {
          cwd: opts.cwd,
          env,
          detached: !IS_WIN,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
}

/**
 * agy reads stdin when it is a pipe and never sees EOF (observed on
 * 1.1.15: `agy models` hangs forever with an open pipe stdin, which is
 * why model discovery silently timed out). Close stdin immediately for
 * every spawn that does not explicitly need to write to it — unless a
 * stdinPayload was provided (long-prompt stream-json transport).
 */
function writeInitialStdin(opts: RunOptions, child: ChildProcess): void {
  if (opts.stdinPayload !== undefined) {
    try {
      child.stdin?.write(opts.stdinPayload)
      child.stdin?.end()
    } catch {
      // ignore — child may have exited already
    }
  } else if (!opts.keepStdin) {
    try {
      child.stdin?.end()
    } catch {
      // ignore — child may have exited already
    }
  }
}

function makeRefreshWatchdog(child: ChildProcess, state: RunState): () => void {
  const arm = (budgetMs: number): void => {
    if (state.watchdog) clearTimeout(state.watchdog)
    state.watchdog = setTimeout(() => {
      if (!state.watchdogGraceUsed) {
        // The timer phase can outrun the poll phase after a blocked event loop;
        // give queued child output one short chance to re-arm us before killing.
        state.watchdogGraceUsed = true
        arm(Math.min(budgetMs, WATCHDOG_GRACE_MS))
        return
      }
      state.timedOut = true
      killTree(child)
    }, budgetMs)
  }
  return () => {
    if (!state.idleBudgetMs || state.idleBudgetMs <= 0 || state.settled) return
    // Real activity resets the grace: each silent stretch gets exactly one.
    state.watchdogGraceUsed = false
    arm(state.idleBudgetMs)
  }
}

function armTurnCap(child: ChildProcess, opts: RunOptions, state: RunState): void {
  if (opts.maxTurnMs !== undefined && opts.maxTurnMs > 0) {
    state.turnCap = setTimeout(() => {
      state.capped = true
      killTree(child)
    }, opts.maxTurnMs)
    state.turnCap.unref?.()
  }
}

export function isBackgroundStderrNoise(line: string): boolean {
  return (
    line.includes('fetchAvailableModels') ||
    line.includes('loadCodeAssist') ||
    line.includes('token refreshed') ||
    line.includes('FetchConfig') ||
    line.includes('ListExperiments') ||
    line.includes('daily-cloudcode-pa.googleapis.com') ||
    line.includes('http_helpers.go') ||
    (line.includes('run.go:') && /retrying in|RESOURCE_EXHAUSTED|code 429/i.test(line)) ||
    line.includes('Reloading system slash commands') ||
    line.includes('Slash commands unchanged')
  )
}

function clearIdleGrace(state: RunState): void {
  if (state.idleGraceTimer !== null) {
    clearTimeout(state.idleGraceTimer)
    state.idleGraceTimer = null
  }
}

/**
 * Arm the idle-grace reaper for a `root agent idle; waiting …` line.
 *
 * The reaper exists for genuinely orphaned background work (a dev server, a
 * blocked GUI dialog) that would otherwise keep print mode alive for hours
 * (#119). It must NOT fire while agy is legitimately waiting for a subagent to
 * wake the root agent — `exemptIdleGrace(true)` is how the attempt layer marks
 * that state (#124). When exempt, the check re-arms instead of killing, and the
 * normal activity watchdog / maxTurnMinutes still bound the wait.
 */
function armIdleGrace(child: ChildProcess, opts: RunOptions, state: RunState): void {
  if (state.idleGraceTimer !== null || state.settled) return
  // agy reports how many pieces of work it is still waiting on. A positive count
  // is proof the wait is legitimate, so terminating after ANY grace would kill a
  // healthy turn (issue #144). The activity watchdog and maxTurnMinutes still
  // bound a genuinely orphaned wait.
  if ((state.idleBackgroundTasks ?? 0) > 0) return
  const graceMs = opts.idleGraceMs ?? IDLE_BACKGROUND_GRACE_MS
  // `idleGraceMinutes: 0` disables the reaper; the activity watchdog and
  // maxTurnMs still bound the turn.
  if (graceMs <= 0) return
  state.idleGraceTimer = setTimeout(() => {
    state.idleGraceTimer = null
    if (state.settled) return
    if (state.idleGraceExempt) {
      // Waiting on a subagent: keep watching, do not kill.
      armIdleGrace(child, opts, state)
      return
    }
    state.idleGraceTerminated = true
    killTree(child)
  }, graceMs)
  state.idleGraceTimer.unref?.()
}

function attachOutputStreams(
  child: ChildProcess,
  opts: RunOptions,
  state: RunState,
  refreshWatchdog: () => void,
): { stdoutDecoder: ReturnType<typeof makeLineDecoder>; stderrDecoder: ReturnType<typeof makeLineDecoder> } {
  // No setEncoding('utf8') on purpose: the raw bytes are decoded line by line
  // through the console code page so Windows GBK tool output survives (issue #37).
  const stdoutDecoder = makeLineDecoder(consoleOutputEncoding())
  const stderrDecoder = makeLineDecoder(consoleOutputEncoding())
  child.stdout?.on('data', (chunk: Buffer) => {
    refreshWatchdog()
    if (opts.reaper && child.pid !== undefined) touchAgyProcess(child.pid)
    // Any new output means agy woke up: a pending idle-grace kill is stale and
    // must not fire mid-turn (issue #124, subagent wake-up race).
    clearIdleGrace(state)
    state.idleObserved = false
    const text = stdoutDecoder.push(chunk)
    if (text === '') return
    state.stdout += text
    if (state.stdout.length > 4_000_000) state.stdout = state.stdout.slice(-2_000_000)
    state.pending += text
    let nl: number
    while ((nl = state.pending.indexOf('\n')) >= 0) {
      const line = state.pending.slice(0, nl).replace(/\r$/, '')
      state.pending = state.pending.slice(nl + 1)
      opts.onLine?.(line)
    }
  })
  let stderrLineBuf = ''
  const handleStderrLine = (line: string): void => {
    if (line === '') return
    if (/root agent idle;\s*waiting/i.test(line)) {
      // agy finished its prompt turn and root agent is now idle, waiting up
      // to hours for background tasks (e.g. dev servers or stuck GUI dialogs).
      // The count it prints says whether that wait is legitimate (issue #144).
      state.idleObserved = true
      const waiting = backgroundTasksFrom(line)
      if (waiting !== null) state.idleBackgroundTasks = waiting
      armIdleGrace(child, opts, state)
    } else if (opts.stderrKeepalive && !isBackgroundStderrNoise(line)) {
      refreshWatchdog()
      if (opts.reaper && child.pid !== undefined) touchAgyProcess(child.pid)
    }
  }
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = stderrDecoder.push(chunk)
    if (text !== '') {
      state.stderr = (state.stderr + text).slice(-4096)
      stderrLineBuf += text
      let nl: number
      while ((nl = stderrLineBuf.indexOf('\n')) >= 0) {
        handleStderrLine(stderrLineBuf.slice(0, nl).replace(/\r$/, ''))
        stderrLineBuf = stderrLineBuf.slice(nl + 1)
      }
      // Also check a complete un-newline-terminated line if it already matches the idle marker.
      if (stderrLineBuf !== '' && /root agent idle;\s*waiting/i.test(stderrLineBuf)) {
        const waiting = backgroundTasksFrom(stderrLineBuf)
        if (waiting !== null) {
          handleStderrLine(stderrLineBuf)
          stderrLineBuf = ''
        }
      }
    }
  })
  child.stderr?.on('end', () => {
    if (stderrLineBuf !== '') {
      handleStderrLine(stderrLineBuf.replace(/\r$/, ''))
      stderrLineBuf = ''
    }
  })
  return { stdoutDecoder, stderrDecoder }
}

function awaitOutcome(
  child: ChildProcess,
  opts: RunOptions,
  state: RunState,
  decoders: { stdoutDecoder: ReturnType<typeof makeLineDecoder>; stderrDecoder: ReturnType<typeof makeLineDecoder> },
  onAbort: () => void,
  started: number,
): Promise<RunOutcome> {
  return new Promise<RunOutcome>((resolve) => {
    let exitFallback: NodeJS.Timeout | null = null
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (state.settled) return
      state.settled = true
      if (opts.reaper && child.pid !== undefined) untrackAgyProcess(child.pid)
      if (exitFallback) {
        clearTimeout(exitFallback)
        exitFallback = null
      }
      if (state.watchdog) clearTimeout(state.watchdog)
      if (state.turnCap) clearTimeout(state.turnCap)
      if (state.idleGraceTimer) clearTimeout(state.idleGraceTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      // Flush the partial tails before settling: a final line without a
      // trailing newline must still be decoded (and parsed) exactly once.
      const stdoutTail = decoders.stdoutDecoder.flush()
      if (stdoutTail !== '') {
        state.stdout += stdoutTail
        state.pending += stdoutTail
      }
      const stderrTail = decoders.stderrDecoder.flush()
      if (stderrTail !== '') state.stderr = (state.stderr + stderrTail).slice(-4096)
      if (state.pending !== '') {
        opts.onLine?.(state.pending)
        state.pending = ''
      }
      resolve({
        code,
        signal,
        timedOut: state.timedOut,
        aborted: state.aborted,
        capped: state.capped,
        idleGraceTerminated: state.idleGraceTerminated,
        stdout: state.stdout,
        stderrTail: state.stderr,
        durationMs: Date.now() - started,
      })
    }
    // Prefer 'close' so buffered stdout/stderr pipes drain completely before settling;
    // keep a bounded fallback after 'exit' in case an inherited grandchild keeps stdio open.
    child.on('close', (code, signal) => finish(code, signal))
    child.on('exit', (code, signal) => {
      if (state.settled || exitFallback !== null) return
      exitFallback = setTimeout(() => finish(code, signal), 1500)
      exitFallback.unref?.()
    })
    child.on('error', (err) => {
      state.stderr = (state.stderr + String(err)).slice(-4096)
      finish(null, null)
    })
  })
}

export function startAgyProcess(opts: RunOptions): RunningProcess {
  const started = Date.now()
  const viaCmd = IS_WIN && isCmdShim(opts.bin)
  // A `.mjs`/`.js`/`.cjs` "bin" is a NODE SCRIPT on every platform, not just
  // Windows: spawning it directly works there only because CreateProcess
  // resolves the association, while POSIX needs an exec bit and a shebang it
  // does not have (EACCES / ENOEXEC). Run it through the running Node binary.
  const isNode = /\.(mjs|js|cjs)$/i.test(opts.bin)
  const env = withAgyQuietEnv(opts.env ?? process.env)
  // Issue #49: the quiet env cannot stop agy's internal `--bg-updater` child
  // (that chain allocates its own console), so pre-empt the update *check*
  // instead. Node-script spawns (the MCP bridge) never touch it.
  if (opts.preemptAutoUpdate !== false && !isNode) preemptAgyAutoUpdate(env)
  // EPIPE on stdin arrives ASYNC as an 'error' event (the try/catch around
  // write/end only guards sync throws). Without a listener Node turns it into
  // an uncaughtException and kills the whole DSH host
  // (crash: WriteWrap.onWriteComplete write EPIPE). Swallow it — a dead child
  // is handled by the exit/close handlers below.
  const child = spawnAgyChild(opts, env, viaCmd, isNode)
  if (opts.reaper && child.pid !== undefined) {
    trackAgyProcess({ pid: child.pid, ...(opts.idleKillMs !== undefined ? { idleKillMs: opts.idleKillMs } : {}), kill: () => killTree(child) })
  }
  const state = createRunState(opts)
  child.stdin?.on('error', () => {})
  writeInitialStdin(opts, child)

  const refreshWatchdog = makeRefreshWatchdog(child, state)
  refreshWatchdog()
  armTurnCap(child, opts, state)

  const onAbort = () => {
    state.aborted = true
    killTree(child)
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  const decoders = attachOutputStreams(child, opts, state, refreshWatchdog)
  const outcome = awaitOutcome(child, opts, state, decoders, onAbort, started)

  return {
    child,
    outcome,
    noteActivity: (budgetMs?: number) => {
      if (budgetMs !== undefined) state.idleBudgetMs = budgetMs
      refreshWatchdog()
    },
    exemptIdleGrace: (exempt: boolean) => {
      state.idleGraceExempt = exempt
      // Raising the exemption cancels a kill that is already scheduled; lifting
      // it re-arms when the child is still sitting on the idle line, so the
      // orphan reaper still fires after a finished subagent wait (#124).
      if (exempt) clearIdleGrace(state)
      else if (state.idleObserved) armIdleGrace(child, opts, state)
    },
    kill: (reason) => {
      if (reason === 'timeout') state.timedOut = true
      else if (reason === 'abort') state.aborted = true
      if (state.watchdog) clearTimeout(state.watchdog)
      if (state.turnCap) clearTimeout(state.turnCap)
      if (state.idleGraceTimer) clearTimeout(state.idleGraceTimer)
      killTree(child)
    },
  }
}

/** Simple one-shot helper for --version / models probes. */
export async function probeProcess(
  bin: string,
  args: readonly string[],
  timeoutMs = 30_000,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
  preemptAutoUpdate?: boolean,
): Promise<RunOutcome> {
  const p = startAgyProcess({ bin, args, timeoutMs, signal, env, preemptAutoUpdate })
  return p.outcome
}
