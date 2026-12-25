// Shared shapes and helpers for the /agy command family. Command groups live in
// sibling modules and are wired together by registry.ts.
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { AgyEvent, PluginConfig } from '../../common/types.ts'
import type { AuthHelper } from '../auth.ts'
import type { ModelCatalog } from '../models.ts'
import type { SessionStore } from '../sessions.ts'
import type { AccountPoolManager } from '../pool.ts'
import type { PoolAuthFlow } from '../pool-auth.ts'
import type { QuotaService } from '../quota.ts'
import type { OneShotResult } from '../oneshot.ts'
import type { EcosystemService } from '../../features/ecosystem/index.ts'
import type { BackgroundWakeStatus } from '../../common/background-types.ts'
import type { GeminiKeyPoolManager } from '../gemini-key-pool.ts'
import type { RoutingChangeBus } from '../../common/routing-bus.ts'

/**
 * ACP pool view for the status surfaces. The three drain/slot fields are
 * optional so host stubs written before they existed still satisfy the shape.
 */
export interface AcpStatusView {
  activeProcesses: number
  sessions: number
  keys: readonly string[]
  drainingProcesses?: number
  drainingKeys?: readonly string[]
  slotOverwriteDetectedCount?: number
  lastSlotRecoveryAt?: number | null
  availableCommands?: readonly import('../../features/acp/protocol.ts').AvailableCommand[]
}

export interface GoalViewLike {
  id: string
  revision: number
  objective: string
  phase: string
  maxGoalRounds?: number
  roundsStarted?: number
  activation?: string
  blockedReason?: { code?: string; message: string }
}

export interface GoalServiceLike {
  get(agent: unknown): GoalViewLike | undefined
  create(agent: unknown, req: { objective: string; maxGoalRounds?: number }): GoalViewLike
  edit(agent: unknown, ref: { id: string; revision: number }, req: { objective: string }): GoalViewLike
  pause(agent: unknown, ref: { id: string; revision: number }): GoalViewLike
  resume(agent: unknown, ref: { id: string; revision: number }): GoalViewLike
  complete(agent: unknown, ref: { id: string; revision: number }): GoalViewLike
  clear(agent: unknown, ref: { id: string; revision: number }): unknown
}

export interface ActiveRunLike {
  readonly length: number
  readonly isSettled: boolean
  readonly conversationId: string | null
  readonly accountHome?: string | undefined
  eventAt(index: number): AgyEvent | undefined
}

export interface CommandDeps {
  cfg: () => PluginConfig
  bin: () => string | null
  version: () => string | null
  auth: () => AuthHelper | null
  catalog: () => ModelCatalog
  store: () => SessionStore
  pool?: () => AccountPoolManager
  poolAuth?: () => PoolAuthFlow
  quota?: () => QuotaService
  geminiKeys?: () => GeminiKeyPoolManager
  routingBus?: () => RoutingChangeBus
  onConfigWritten?: (key: string, value: unknown) => void
  lastRun: () => {
    processOk: boolean
    processCode: string
    toolErrors: readonly string[]
    durationMs: number
    model: string
    tokenSpeed?: { lastTps: number | null; avgTps: number | null; outputTokens: number; measuredSteps: number; generatingMs: number }
  } | null
  setOverride: (key: string, value: unknown) => void
  notifyPicker?: () => void
  runDoctor: () => Promise<string>
  sessions?: () => { get(id: unknown): unknown } | undefined
  sessionWorkspace?: (sessionId: string) => string | undefined
  goals?: () => GoalServiceLike | undefined
  agents?: () => { get(id: unknown): unknown } | undefined
  imageService?: () => import('../image.ts').ImageService
  mediaService?: () => import('../../features/media/index.ts').MediaCapabilityService
  readImage?: import('../media.ts').MediaReader
  mediaDir?: () => string
  acpStatus?: () => AcpStatusView
  backgroundStatus?: () => BackgroundWakeStatus
  ecosystem?: () => EcosystemService
  forkAcpSession?: (opts: { sessionId: string; cwd: string; signal?: AbortSignal }) => Promise<{ sessionId: string } | null>
  evictAcpAccount?: (accountId: string) => void
  evictAcpGeminiKeys?: (force?: boolean) => void
  activeRun?: (sessionId: string) => ActiveRunLike | undefined
  runOnce?: (req: {
    prompt: string
    model?: string
    effort?: string
    mode?: string
    cwd?: string
    disableSlashCommands?: boolean
    timeoutMs?: number
    signal?: AbortSignal
    readPaths?: readonly string[]
    schema?: unknown
    agent?: string
    sandbox?: boolean
    agySettings?: string
    conversationId?: string
  }) => Promise<OneShotResult>
  forksFile?: string
}

/** Parsed invocation handed to every command group. */
export interface CommandContext {
  sub: string
  arg: string
  parts: readonly string[]
  raw: string
  invocation?: CommandInvocation
}

export type CommandHandler = (deps: CommandDeps, ctx: CommandContext) => Promise<CommandResult> | CommandResult

export const HELP = [
  '**/agy** — Antigravity (agy CLI) bridge',
  '- `/agy status` — binary, version, auth, mode, catalog, bindings',
  '- `/agy cache-stats` (`/agy cache`) — per-day cache hit rate and cold-start reasons',
  '- `/agy pool` / `/agy accounts` — account pool, live quota %, cooldowns',
  '- `/agy goal [status|set <obj>|edit <obj>|pause|resume|complete|clear]` — inspect or control the current DSH goal',
  '- `/agy session [info|clear]` — view or drop the current session agy binding',
  '- `/agy add-account [alias]` — create an isolated account slot (then run `/agy auth <id>`)',
  '- `/agy use <id|alias> [family]` / `/agy set-active` — switch active account (`gemini|claude`)',
  '- `/agy enable-account <id|alias>` — enable an account slot',
  '- `/agy disable-account <id|alias>` — disable an account slot (skips in rotation)',
  '- `/agy refresh-quota` — query Google backend for fresh quota %',
  '- `/agy clear-cooldown [id|alias] [family]` — reset cooldown timers (and any active low-quota bench)',
  '- `/agy remove-account <id|alias>` — delete an account slot',
  '- `/agy plan <id|alias> <pro|pro-trial|plus|ultra|free|enterprise|auto>` — pin the plan badge (quota data cannot tell Pro from Ultra)',
  '- `/agy credits [id|alias] [on|off|default|balance]` — toggle AI Credits overage or query credit balance',
  '- `/agy reset-card [id|alias] [claim <resetId>]` — inspect or redeem banked quota reset cards',
  '- `/agy auth [id|alias|email]` — login to the primary or reauthenticate an existing account',
  '- `/agy auth-status` — check the current or most recent login result',
  '- `/agy auth-mode <google_pool|pool_fallback|gemini_api_key>` — switch Google pool, pool + key waterfall fallback, or standalone Gemini API Key mode',
  '- `/agy fallback-order <credits_then_key|key_then_credits>` — set L2 AI Credits vs L3 Gemini Key fallback order',
  '- `/agy pool-policy <expiry_first|manual_order>` — select expiry-first vs manual account ordering',
  '- `/agy gemini-key [status|list|add <key> [alias]|set <key>|use <id|alias>|enable|disable|rm|clear-cooldown|clear]` — manage `GEMINI_API_KEY` pool',
  '- `/agy auth-code <code>` — finish login by pasting the code (fallback)',
  '- `/agy import <refresh_token_or_json> [alias]` (`/agy import-token`) — import account via refresh token or JSON',
  '- `/agy models` — refresh and list discovered models',
  '- `/agy image <prompt> [-a ratio] [-n name] [-i ref] [-o out] [--model id] [--effort lvl] [--backend auto|agy_oauth|gemini_app|gemini_api_key]` (`/agy img`) — generate/edit image',
  '- `/agy video <prompt> [-a 16:9|9:16] [-d sec] [--format video|gif] [-i ref] [-o out] [--backend ...] [--wait]` — generate Veo video (accepts image attachments for I2V)',
  '- `/agy music <prompt> [--genre g] [-d sec] [--instrumental] [--format mp3|wav] [--prev id] [-o out] [--backend ...] [--wait]` — generate Lyria music',
  '- `/agy tts <text> [--voice name] [--style style] [-o out]` — synthesize speech (RIFF WAV) via Gemini TTS API',
  '- `/agy research <query> [--depth standard|max] [-o out] [--backend ...] [--wait]` — run Gemini Deep Research',
  '- `/agy media-jobs [list|status <jobId>|cancel <jobId>]` — inspect or cancel async media/research jobs',
  '- `/agy btw <question>` — ask an isolated side question in read-only mode without altering session state',
  '- `/agy fork [list|restore <id>|<prompt>]` — snapshot, branch, or restore an agy conversation fork',
  '- `/agy grill [topic]` / `/agy grill-me [topic]` — structured design interview to surface trade-offs & decisions',
  '- `/agy learn [--apply] [focus]` — distill a reusable Skill or Rule from this session (optionally save to `.agents/`)',
  '- `/agy compact [focus]` — summarize session context and reset the agy conversation binding',
  '- `/agy plugins [list|enable <id>|disable <id>]` — inspect or toggle installed Antigravity plugins',
  '- `/agy mcp` / `/agy skills` / `/agy agents [list|use <name>|off]` — inspect MCP servers, skills/rules, and custom agents',
  '- `/agy sync-ecosystem` / `/agy sync` — mirror primary plugins, skills, rules, agents, and MCP config to pool accounts',
  '- `/agy mode <skip|auto|plan|accept-edits>` — permission mode (next turn)',
  '- `/agy sandbox [on|off]` — toggle OS terminal sandbox (`--sandbox`)',
  '- `/agy agent [name|off]` — select default custom Markdown agent (`--agent`)',
  '- `/agy settings [show|<json-or-path>|clear]` — set per-session `agy --settings` override',
  '- `/agy transport [cli|acp|status]` — switch between CLI `-p` and persistent `agy acp`',
  '- `/agy wakeup [on|off|status]` — toggle cross-turn background timer/task wakeup or inspect active watches',
  '- `/agy quota-poll <1-1440>` (`/agy quota-interval`) — set the background full quota scan interval in minutes',
  '- `/agy effort <low|medium|high|xhigh|max|default>` — default reasoning effort',
  '- `/agy dispatch [minutes|off]` — credential-slot wait cap per attempt (omit to inspect; `off` = unlimited)',
  '- `/agy dispatch-retries <n>` — extra dispatch attempts after the cap',
  '- `/agy parallel [on|off]` — inspect or toggle same-account parallel agy runs (Windows slot fast path)',
  '- `/agy max-concurrent [n|off]` — inspect or cap concurrent agy request streams (off = unlimited, native)',
  '- `/agy workspace [path]` — set the agy working directory (absolute path; omit to show)',
  '- `/agy add-dir [list|add <path>|remove <path>|clear]` (`/agy add-dirs`) — manage extra workspace directories (`--add-dir`)',
  '- `/agy conversations [list|clean|compact]` (`/agy convs`) — inspect, prune, or compact saved agy conversation storage',
  '- `/agy clear` — drop the most recent conversation binding',
  '- `/agy doctor` — write a diagnostic report and return its path',
  '- `/agy help` — this text',
  '',
  '**Top-level Quick Commands (`/a*` & `/tsl`)**',
  '- `/atw <question>` — read-only side question dock (alias of `/agy btw`)',
  '- `/tsl [turn|--text ...|auto on|off]` — Gemini plain-language translation card',
  '- `/aplan [task]` · `/agoal <obj|status|pause|...>` · `/agrill [topic]` · `/aboost [task]` — direct conversation launch (`/aplan` enforces read-only plan mode)',
  '- `/aswarm <task>` · `/ateamwork <task>` · `/aschedule <task>` · `/abrowser <task>` · `/acmd </cmd|list>` — native agy workflow passthrough into this session',
  '- `/acompact [focus]` · `/afork [list|restore <id>]` · `/alearn [--apply] [focus]` — session compaction, branching, and `.agents/` skill extraction',
].join('\n')

export function ok(text: string): CommandResult {
  return { kind: 'success', text }
}

export function err(text: string): CommandResult {
  return { kind: 'error', text }
}
