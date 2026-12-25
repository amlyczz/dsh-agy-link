// Pure resolution of "what kind of call is this?".
//
// This used to be the first ~100 lines of AgyAdapter.streamAttempt: purpose
// booleans, aux gate, permission mode, session/workspace fallback, tool mode.
// Keeping it pure makes the matrix testable without spawning agy.
import { LlmError } from '@deepseek-ai/dsh-llm'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgyGenerateOptions, AgyTranslateSession } from '../common/protocol.ts'
import { Err, type PermissionMode, type PluginConfig } from '../common/types.ts'
import { stateDir } from '../common/config.ts'
import { agyBinDiagnostics } from '../runtime/agy/bin.ts'
import { mergeWorkspaceDirs } from './workspace-dirs.ts'

/** Purposes this adapter gives dedicated behaviour to. */
export type KnownCallPurpose = 'chat' | 'compaction' | 'session-title' | 'translation' | 'image'

/**
 * A declared call purpose. `dsh-llm` states that a forwarding adapter may
 * accept any string, and producer packages declare their own purposes through
 * module augmentation (`LlmRequestPurposeMap`, e.g. dsh-timeline's
 * `'timeline-report'`). The set is therefore open by design: an undeclared
 * purpose is a host-declared *auxiliary* call, not an error (issue #262).
 */
export type CallPurpose = KnownCallPurpose | (string & {})

const KNOWN_CALL_PURPOSES: ReadonlySet<string> = new Set<KnownCallPurpose>([
  'chat', 'compaction', 'session-title', 'translation', 'image',
])

export interface CallContext {
  cfg: PluginConfig
  bin: string
  purpose: CallPurpose
  isReview: boolean
  isTitle: boolean
  isCompaction: boolean
  isTranslate: boolean
  isImage: boolean
  /** A purpose this adapter has no dedicated behaviour for (issue #262). */
  isCustomAux: boolean
  isAux: boolean
  translateSession: AgyTranslateSession | null
  isTranslateSession: boolean
  permissionMode: PermissionMode
  sessionKey: string
  workspaceRoot: string
  /** Additional DSH multi-folder workspace directories (empty when pinned/aux). */
  workspaceDirs?: readonly string[]
  /** True when this is a pure-text aux call running in the neutral dir. */
  neutralAuxWorkspace: boolean
  isCodeMode: boolean
  hasToolSupport: boolean
}

export interface CallContextInput {
  options: AgyGenerateOptions
  cfg: PluginConfig
  bin: string | null
  sessionCwd?: (sessionKey: string) => string | undefined
  sessionWorkspaceDirs?: (sessionKey: string) => readonly string[]
  warnOnce: (key: string, message: string) => void
  /** Process cwd override for tests; defaults to process.cwd(). */
  cwd?: string
}

/**
 * Stable, empty working directory for pure-text auxiliary calls. Created once
 * under the plugin state dir; never deleted so the path (and therefore agy's
 * system-prompt prefix) stays identical across processes and calls.
 */
function auxWorkspaceDir(): string {
  const dir = join(stateDir(), 'aux-cwd')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return stateDir()
  }
  return dir
}

/**
 * Effective agy permission mode for one turn.
 *
 * DSH plan mode is a READ-ONLY contract. `cfg.permissionMode` is static and
 * defaults to `skip` (`--dangerously-skip-permissions`); without this override
 * agy can write files while the host believes it is only planning (issue #113).
 * The caller supplies `dshPlanMode` from a CURRENT-turn signal (the host only
 * exposes `exit_plan_mode` while plan mode is active), never from stale
 * history, so exiting plan mode restores the configured mode immediately.
 * Auxiliary calls already have their own read-only policy.
 */
export function effectivePermissionMode(
  configured: PermissionMode,
  dshPlanMode: boolean,
  isAux: boolean,
): PermissionMode {
  return dshPlanMode && !isAux ? 'plan' : configured
}

/**
 * Message for a missing agy executable.
 *
 * A bare "not found on PATH" is unactionable: the user cannot tell whether the
 * CLI is missing, installed outside the probed locations, or simply not on the
 * PATH the GUI host inherited. The message therefore names the locations that
 * were probed and both documented ways to point the plugin at a binary the
 * probes do not cover.
 */
export function agyNotInstalledMessage(cfg: PluginConfig): string {
  const diag = agyBinDiagnostics(cfg)
  const lines = [
    'agy binary not found — install it via https://antigravity.google/docs/cli/install',
    'probed ' + diag.probed.length + ' location(s): ' + diag.probed.join(', '),
  ]
  if (diag.configured !== '') {
    lines.push('configured agyBin (' + diag.configured + ') does not exist either')
  }
  lines.push(diag.installHint)
  lines.push('if agy is installed elsewhere, set the plugin config agyBin to its absolute path, or the DSH_AGY_BIN environment variable')
  lines.push('run /agy doctor for a full report')
  return lines.join('\n')
}

export function resolveCallContext(input: CallContextInput): CallContext {
  const { options, cfg, bin } = input
  if (!bin) {
    throw new LlmError(agyNotInstalledMessage(cfg), Err.AGY_NOT_INSTALLED)
  }

  const isReview = typeof options.system === 'string' && options.system.includes('REVIEW_POLICY')
  const declared = typeof options.purpose === 'string' ? options.purpose.trim() : ''
  // An empty or whitespace-only string is a malformed classification, not a declared purpose.
  const purpose: CallPurpose = declared === '' ? 'chat' : declared
  const isTitle = purpose === 'session-title'
  const isCompaction = purpose === 'compaction'
  const isTranslate = purpose === 'translation'
  const isImage = purpose === 'image'
  // dsh-llm only stamps `purpose` on auxiliary calls, so anything this adapter
  // does not recognise is still background work — treating it as a chat turn
  // both misclassifies the call and crashes purposePolicy (issue #262).
  const isCustomAux = !KNOWN_CALL_PURPOSES.has(purpose)
  // Title calls are aux, but must not be forced into plan mode (that drops the
  // length/format constraints).
  const isAux = isCompaction || isTitle || isReview || isTranslate || isImage || isCustomAux

  // Image may override the configured mode for one call (headless `skip`).
  // Everything else keeps the historical rules: aux runs are read-only plan
  // mode; titles keep the configured mode.
  const imageMode = isImage ? options.agyPermissionMode : undefined
  const permissionMode: PermissionMode =
    imageMode === 'skip' || imageMode === 'auto' || imageMode === 'plan' || imageMode === 'accept-edits'
      ? imageMode
      : isAux && !isTitle && !isImage
        ? 'plan'
        : cfg.permissionMode

  // Translation with its OWN agy conversation: setup is sent once, text every
  // later call. Bound under `${sessionKey}#tsl`.
  const rawTranslate = isTranslate ? options.agyTranslateSession : undefined
  const translateSession: AgyTranslateSession | null =
    rawTranslate === undefined
      ? null
      : { setup: String(rawTranslate.setup ?? ''), text: String(rawTranslate.text ?? '') }
  const isTranslateSession = translateSession !== null

  if (isAux && !isReview && !isTranslate && !isImage && !cfg.allowAuxiliary) {
    throw new LlmError('auxiliary calls are disabled for the antigravity route (allowAuxiliary: false)', Err.AUX_DISABLED)
  }

  const toolNames = new Set((options.tools ?? []).map((t) => t.name))
  const isCodeMode = toolNames.has('run_code') && !toolNames.has('agy_tool')
  const hasToolSupport = options.tools === undefined || toolNames.has('agy_tool') || toolNames.has('run_code')
  const sessionKey = options.sessionId !== undefined ? String(options.sessionId) : ''

  // cwd precedence: explicit config > the DSH session's own workspace >
  // the host process cwd. The last fallback can land agy in an UNRELATED
  // directory, so warn loudly once per session instead of failing the turn.
  let workspaceRoot = cfg.workspaceRoot
  if (workspaceRoot === '') {
    const fromSession = sessionKey !== '' ? input.sessionCwd?.(sessionKey) : undefined
    if (fromSession !== undefined && fromSession !== '') {
      workspaceRoot = fromSession
    } else {
      workspaceRoot = input.cwd ?? process.cwd()
      const hashedHint = sessionKey.startsWith('h:session:')
        ? ' (hashed sessionId suggests another plugin/middleware rewrote options.sessionId; set workspaceRoot as a workaround)'
        : ''
      input.warnOnce(
        'cwd:' + (sessionKey || 'anon'),
        'session workspace unresolved (sessionId=' + (sessionKey || 'none') + ') — running agy in the DSH process cwd: ' + workspaceRoot + hashedHint,
      )
    }
  }

  // Pure-text auxiliary work must not pay the project prefix. agy loads
  // GEMINI.md / AGENTS.md / workspace context into every one-shot aux process
  // (~15-20k uncached tokens at 0% cache). A stable empty directory keeps the
  // prefix tiny and identical across calls, so Gemini's implicit cache can hit
  // after the first one. Titles/compaction/translation never read files.
  const neutralAuxWorkspace = cfg.auxNeutralWorkspace && cfg.workspaceRoot === ''
    && (isTitle || isCompaction || isTranslate || isCustomAux)
  if (neutralAuxWorkspace) {
    workspaceRoot = auxWorkspaceDir()
  }
  const workspaceDirs = cfg.workspaceRoot === '' && !neutralAuxWorkspace && sessionKey !== ''
    ? mergeWorkspaceDirs(workspaceRoot, input.sessionWorkspaceDirs?.(sessionKey))
    : []

  return {
    cfg,
    bin,
    purpose,
    isReview,
    isTitle,
    isCompaction,
    isTranslate,
    isImage,
    isCustomAux,
    isAux,
    translateSession,
    isTranslateSession,
    permissionMode,
    sessionKey,
    workspaceRoot,
    workspaceDirs,
    neutralAuxWorkspace,
    isCodeMode,
    hasToolSupport,
  }
}
