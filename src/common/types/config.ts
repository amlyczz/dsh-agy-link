// Plugin identity, the user-facing config shape, and its defaults.

import type { FallbackModelDef } from '../model-lineup.ts'
import type { MediaConfigFields } from '../media-config.ts'
import type { AuthMode, PoolFallbackOrder, PoolSelectionPolicy, RouteTier } from '../routing-types.ts'

export type { AuthMode, PoolFallbackOrder, PoolSelectionPolicy, RouteTier }

export const PROVIDER_ID = 'antigravity'
export const PLUGIN_ID = 'agy-link'
export const PKG_NAME = 'dsh-agy-link'

export type PermissionMode = 'skip' | 'auto' | 'plan' | 'accept-edits'

export type AgyTransportMode = 'cli' | 'acp'

export type WarmupWindowMode = 'weekly' | '5h' | 'both'
export type TranslateDisplayMode = 'card' | 'replace'


export interface PluginConfig extends MediaConfigFields {
  enabled: boolean
  /** Absolute path to the agy binary; empty string = resolve from PATH. */
  agyBin: string
  /** Extra argv appended to every spawn (escape hatch). */
  extraArgs: readonly string[]
  permissionMode: PermissionMode
  /** Run agy with terminal sandboxing enabled (`--sandbox`). */
  sandbox: boolean
  /** Default custom agent name (`--agent`, empty = agy default). */
  agent: string
  /** Inline JSON object or path passed to `agy --settings`. */
  agySettings: string
  /** Execution transport: short-lived `-p` CLI or persistent `agy acp` stdio server. */
  transport: AgyTransportMode
  /** Register the `agy_image` DSH tool so any model can generate images via agy. */
  imageTool: boolean
  /** Automatically mirror primary account MCP/plugins/skills/rules into isolated pool accounts. */
  syncAccountCustomizations: boolean
  /** Per-file byte cap for non-image multimodal attachments (PDF/audio/video, default 20 MiB). */
  mediaMaxFileBytes: number
  defaultModel: string
  defaultEffort: string
  /** Orchestrator Planner (upstream) model id (empty = agy default). */
  orchestratorPlannerModel: string
  /** Orchestrator Planner thinking effort id (empty = model/agy default). */
  orchestratorPlannerEffort: string
  /** Orchestrator Executor (downstream) model id (empty = agy default). */
  orchestratorExecutorModel: string
  /** Orchestrator Executor thinking effort id (empty = model/agy default). */
  orchestratorExecutorEffort: string
  /** Watchdog for one full agy -p run. */
  timeoutMs: number
  /**
   * Idle budget while an agy tool step is still open (ACTIVE without
   * DONE/ERROR). A long build/compile is legitimately silent on stdout, so
   * the watchdog gets this larger budget instead of `timeoutMs`. Default 240
   * minutes (the print-mode ceiling). Set 0 to disable the raise: a tool step
   * that never completes then dies after `timeoutMs` and fails the turn
   * loudly instead of holding the session for hours.
   */
  longToolIdleMinutes: number
  /**
   * Hard wall-clock cap for a single turn, in minutes (0 = unlimited). The idle
   * watchdog re-arms on every output line, so without this a self-driving agy
   * loop that keeps printing can run unbounded (issue #92).
   */
  maxTurnMinutes: number
  /**
   * Grace (minutes) before the `root agent idle; waiting for N background
   * task(s)` reaper kills the agy process tree. agy prints that line while it
   * legitimately waits for a build, integration test or Docker job it launched;
   * the former hard-coded 5 s killed those turns and surfaced as
   * `agy stream ended without a result event` (issue #144). Default 10 minutes,
   * which stays below the normal generation idle budget (`timeoutMs`, at least
   * 15 min) so a real orphan is still reclaimed. 0 disables the reaper: the
   * activity watchdog and `maxTurnMinutes` then bound the turn alone.
   */
  idleGraceMinutes: number
  /** `--print-timeout` duration passed to the agy CLI (e.g. "60m"). Decoupled from `longToolIdleMinutes`. */
  printTimeout: string
  /** Numeric `--print-timeout` budget in ms when `printTimeout` is omitted or unparseable (default 4 h). */
  printTimeoutMs: number
  /** Reap tracked silent CLI `agy` children after this many ms of zero stdio activity (0 disables the idle reap). */
  agyIdleKillMs: number
  /** Enable background & post-request CLI `agy` process reaping. */
  agyReaper: boolean
  /** Hard cap (minutes) on the credential-slot wait before release+retry; 0 = unlimited. */
  dispatchTimeoutMinutes: number
  /** Extra dispatch attempts after a credential-slot hard-cap timeout. */
  dispatchRetries: number
  /**
   * Same-account credential-slot fast path: parallel runs on one account,
   * exclusive only for account switches (Windows credential slot).
   */
  parallelSameAccount: boolean
  /**
   * Reap MCP servers orphaned by short-lived agy probes (agy forks every MCP
   * server from the user registry for `models`/`/usage`/`--version` and does not
   * kill them on exit). Only processes whose parent is already dead are killed.
   */
  reapOrphanMcp: boolean
  /**
   * Kill `agy acp` processes this plugin spawned but no longer tracks.
   *
   * The reaper only touches a process that PROVES it belongs to this plugin
   * (its `--log-file` points into `<DSH_HOME>/agy-link/logs`), so a sibling
   * plugin's `agy acp` in the same DSH host is never killed — that mis-kill
   * made ds-harness-remote's Antigravity backend restart every few seconds
   * until its budget ran out (2026-12-04).
   *
   * Default true: a forgotten `agy acp` holds the credential slot and its MCP
   * children forever. Set false to disable the reaper entirely.
   */
  reapStrayAcp: boolean
  /** Preserve a newer external standalone AGY sign-in in the Windows credential slot instead of overwriting it (#145, default: true). */
  respectExternalSignIn: boolean
  /**
   * macOS opt-in: use file-based isolated pool credentials exclusively and skip
   * all macOS `security` Keychain calls so SecurityAgent never prompts for the
   * login keychain password. Disables system-HOME primary account login/activation.
   */
  macFileAuthOnly: boolean
  maxConcurrent: number
  contextWindowDefault: number
  maxTokensDefault: number
  /**
   * Prepend `options.system` to the agy prompt. Opt-in for ordinary turns,
   * because agy owns its own agent instructions and stacking DSH's rendered
   * prompt on top invites conflicts. Host authorization-review calls (those
   * carrying REVIEW_POLICY) always forward their system prompt regardless of
   * this flag: the output protocol lives there, and dropping it makes the
   * reviewer answer in prose instead of the required JSON object.
   */
  forwardSystemPrompt: boolean
  /**
   * Run pure-text auxiliary calls (session-title / compaction / translation)
   * in a stable empty directory instead of the session workspace. agy loads
   * the project's GEMINI.md/AGENTS.md and workspace context into every
   * one-shot aux process (~15-20k uncached tokens each, 0% cache); a neutral
   * cwd keeps that prefix small and cacheable across calls. Default: true.
   */
  auxNeutralWorkspace: boolean
  /** Apply semantic-preserving rewrites to forwarded harness system prompts to avoid upstream prompt-fingerprint false 429 / shallow degradation (default: true). */
  cloakSystemPrompt: boolean
  digestMaxChars: number
  /**
   * Character budget for the history digest used to seed a brand-new agy
   * conversation (first contact, account switch, model switch, compaction
   * re-seed). Generous on purpose: modern models are 1M-token class, and a
   * small budget silently dropped most of a long session on every account
   * switch. Default 660K, sized for 1M-token-class models.
   */
  contextTransferMaxChars: number
  /**
   * Byte budget for INLINING the context-transfer digest into one prompt.
   * agy 1.4.x truncates a single user message at 192,000 UTF-8 bytes and the
   * cut lands on the TAIL, so a huge inline digest used to swallow the live
   * request that followed it. Keep this well below that ceiling.
   */
  contextTransferMaxBytes: number
  /**
   * Above this many UTF-8 bytes the digest is written to a temp .md file and
   * referenced by path instead of inlined: agy then reads it in pages, which is
   * the only way a long history can use the model's real (1M-token) window.
   */
  contextTransferFileAboveBytes: number
  /**
   * Byte budget the plugin keeps for one prompt (default 150,000; agy's own
   * ceiling is ~192,000 and its system prompt, tool schemas and skills count
   * against it too — about 27 KB in the installation that reported issue #223,
   * which is why the default leaves 42 KB of room). Lower it further when agy
   * still truncates a request that is inside the default budget. Range
   * 16,000–192,000; other values fall back to the default.
   */
  promptMaxBytes: number
  /** Byte cap for the file-backed digest (not bounded by agy's message cap). */
  contextTransferFileMaxBytes: number
  modelsCacheTtlMs: number
  /** Allow compaction / session-title auxiliary calls to spawn agy. */
  allowAuxiliary: boolean
  /** Hard character cap for compaction prompts built from history. */
  compactionMaxChars: number
  /** Lock the working directory for agy spawns; empty string = process.cwd(). */
  workspaceRoot: string
  /** Extra directories always granted to agy (`--add-dir` / ACP `additionalDirectories`). */
  addDirs: readonly string[]
  fallbackModels: readonly FallbackModelDef[]
  /**
   * Model ids hidden from the DSH model picker (deny-list: anything not
   * listed stays visible, so newly discovered models appear by default).
   * resolveModel still accepts hidden ids so in-flight sessions keep working.
   */
  hiddenModels: readonly string[]
  /**
   * Model ids the picker is ALLOWED to show (allow-list). Empty = no
   * restriction, so every discovered model stays visible — an allow-list that
   * defaults to "nothing" would silently empty the model menu on upgrade.
   * Applied AFTER `hiddenModels`, so a deny-listed id stays hidden even when
   * it also appears here.
   */
  selectedModels: readonly string[]
  /**
   * Custom `message.source.kind` patterns (exact or trailing `*` wildcard)
   * treated as real human inputs (e.g. external chat-channel bridges using
   * `plugin:<channel>`). Overrides synthetic filtering and enables multi-message
   * turn merging and mid-turn steer detection for matching sources.
   */
  userSourceKinds: readonly string[]
  /**
   * Additional `message.source.kind` patterns (exact or trailing `*` wildcard)
   * treated as synthetic harness context noise.
   */
  syntheticSourceKinds: readonly string[]
  askTool: boolean
  /**
   * Default effort for `agy_ask` calls that name no level (argument or model
   * word). Empty = use `defaultEffort` like every other call.
   */
  askDefaultEffort: string
  /** Directory where inbound images are staged for agy (path-based multimodal). */
  mediaDir: string
  /** Images older than this are swept from mediaDir. */
  mediaTtlMs: number
  /** Per-image byte cap for staging; larger images are skipped with a note. */
  mediaMaxBytes: number
  /** Max images staged per model call. */
  mediaMaxImages: number
  /** Experimental: expose DSH tools to agy over a local MCP bridge. */
  mcpBridge: boolean
  /** Protect third-party MCP servers by auto-wrapping invalid array JSON Schemas (independent of mcpBridge, default: true). */
  mcpSchemaDoctor: boolean
  /** Leave web search and fetch to AGY instead of exposing the two DSH tools. */
  mcpNativeWeb: boolean
  mcpBridgeScope: 'all' | 'host-only'
  /** Registry destination, or `acp` to publish directly to each ACP session. */
  mcpConfigScope: 'global' | 'workspace' | 'both' | 'acp'
  /** Absolute override for the agy MCP registry file. Empty = <agy home>/.gemini/config/mcp_config.json */
  mcpConfigPath: string
  /** Comma-separated tool-name allowlist for the MCP bridge (empty = all non-internal). */
  mcpToolAllowlist: string
  /** Comma-separated extra tool names to request eager on AGY 1.5.26+ and protect from legacy size pruning. */
  mcpEagerTools: string
  /** Run the startup agy version/catalog probe in the background (default: true). */
  bootProbeEnabled: boolean
  /** Bridge CLI `ask_question` (`PostToolUse` hook) and MCP `ask_user_question` directly to DSH `ctx.userQuestions` (default: true). */
  askQuestionBridge: boolean
  /** Absolute override for the agy hooks registry file. Empty = <agy home>/.gemini/config/hooks.json */
  hooksConfigPath: string
  /** Let the DSH executor authorize its own session-scoped subagent tools. */
  mcpUseHostToolPolicy: boolean
  /**
   * Opt-in per-tool wire-byte cap for all AGY versions (0 = disabled).
   * Exceeding the cap removes `antigravity/alwaysLoad` and preserves the descriptor.
   */
  mcpAlwaysLoadMaxBytes: number
  /** Maximum requests allowed per minute across all sessions (0 = disabled). */
  rateLimitPerMinute: number
  /** Automatically fallback to available lower-tier model if active model is exhausted. */
  autoFallbackModel: boolean
  /** Days to retain historical agy CLI log files before automatic sweep (default: 7). */
  logRetentionDays: number
  /** Opt-out and suppress Google Cloud Code / Antigravity telemetry tracking. */
  disableTelemetry: boolean
  /** Background quota polling interval in ms (default 60 min; clamped >= 60s). Lower = more risk-control exposure. */
  quotaPollIntervalMs: number
  /**
   * Upper bound (ms) on waiting for a temporarily drained pool's next reset
   * (quota window or cooldown) before an account is picked again. A reset
   * further away than this still fails the call, reporting the real state and
   * the earliest-reset time. 0 restores the legacy fail-fast path.
   */
  poolResetWaitMs: number
  /**
   * Fetch quota statistics via official `agy -p /usage` CLI execution instead
   * of direct Node.js REST calls to Google internal endpoints (default: true).
   */
  quotaViaCli: boolean
  /**
   * Global proxy URL (http:// or socks5://) applied to every agy spawn and
   * Google API call. An account's dedicated proxyUrl wins over this; empty
   * string = direct connection. GUI apps don't inherit shell proxy env, so
   * desktop installs need this (or per-account proxies) to reach Google.
   */
  proxyUrl: string
  /**
   * Opt-in `CLOUD_CODE_URL` override for model traffic (issue #265). Empty =
   * agy's upstream; never deletes an inherited value; quota probes ignore it.
   */
  cloudCodeUrl: string
  /**
   * Pre-empt agy's built-in auto-updater before every spawn (issue #49).
   *
   * agy >= 1.4.2 ignores AGY_CLI_DISABLE_AUTO_UPDATE for the `--bg-updater`
   * child it spawns itself, and that child's `agy --version` grandchild
   * allocates a visible console window on Windows. Refreshing
   * `<agy home>/last_check.timestamp` keeps agy on its 15-minute fast path, so
   * the child chain never starts. Default: true on Windows, false elsewhere.
   * Cost: the agy home used by this plugin stops doing automatic update checks
   * (`agy update` still works); set false to restore agy's own behaviour.
   */
  suppressAgyAutoUpdate: boolean
  /**
   * 7-day weekly quota auto-warmup (smart reset activation): automatically
   * sends a minimal probe when an account reaches its weekly reset window or
   * cold start, activating the 7-day upstream timer.
   */
  autoWarmup: boolean
  /** Models monitored/used for auto-warmup. Defaults to the Gemini Flash + Claude lineup picks. */
  warmupModels: readonly string[]
  /** Quota windows eligible for auto-warmup: 'weekly' (default), '5h', or 'both'. */
  warmupWindows: WarmupWindowMode
  /** Optional daily scheduled warmup wall-clock time (`HH:MM`, empty = event-driven/default). */
  warmupDailyTime: string
  /** Optional IANA timezone for `warmupDailyTime` (e.g. `Asia/Shanghai`, empty = local timezone). */
  warmupTimezone: string
  /** Optional fixed warmup interval in hours (0 = disabled, 1..168). */
  warmupIntervalHours: number
  /**
   * Hard cap on CLI probes per warmup run (`0` = unlimited).
   *
   * A pool of N accounts × up to 4 model families can queue dozens of probes
   * from one egress IP. Manual/scheduled runs stop here and report the rest as
   * skipped instead of bursting through every account.
   */
  warmupMaxProbesPerRun: number
  /**
   * Auto "plain language" translation after every completed agent turn
   * (default OFF). The finished turn's final answer is sent to the translate
   * model and the result is persisted as a `plugin:agy-link/translation`
   * session record, rendered as a labelled Gemini card under that reply.
   */
  autoTranslate: boolean
  /**
   * How a translated reply is shown (default `card`). `card` keeps the reply and
   * adds the Gemini card under it; `replace` shows the translation in the
   * reply's place, with a toggle back to the original. Display only: the
   * session (and so the model's own context) always keeps the original text.
   */
  translateDisplay: TranslateDisplayMode
  /** Model used for translation (default: the preferred Gemini Flash; falls back through the live catalog). */
  translateModel: string
  /**
   * Reasoning effort for effort-capable translate models (default `medium`).
   * Measured on real agy for one 964-char reply: low ≈ 12s, medium ≈ 33s,
   * high ≈ 45s — and the high-effort output also reads more like a formal report.
   */
  translateEffort: string
  /** Target language wording passed to the translator prompt. */
  translateTargetLanguage: string
  /** Per-request source text cap; longer answers are chunked by paragraph. */
  translateMaxChars: number
  /** Output token cap for one translation call. */
  translateMaxTokens: number
  /** Watchdog for one translation call. */
  translateTimeoutMs: number
  /** Extra attempts after the first failed translation (each retry re-picks an account). */
  translateRetries: number
  /** Skip translating turns already produced by the translate model itself. */
  /**
   * Run translations inside ONE agy conversation per DSH session (1:1), so the
   * persona — including that session's id, its workspace and where its history
   * lives — is sent once and every later translation sends only the source text.
   */
  translateBindConversation: boolean
  translateSkipSameModel: boolean
  /** Minimum spacing between automatic translations inside one session (0 = no throttle). */
  translateMinIntervalMs: number
  /**
   * Show Antigravity status badge in the conversation header toolbar (default: true).
   * Set false to hide it (especially on mobile / narrow viewports).
   */
  showHeaderBadge: boolean
  /**
   * Show per-message plain-language translate action button in chat assistant actions (default: true).
   * Set false to hide the "译成人话" Gemini button.
   */
  showTranslateAction: boolean
  /**
   * Show multi-agent Orchestration UI & orchestrator models/controls (default: true).
   * Set false to hide the header 编排 button, right sidebar Orchestration tab,
   * orchestrator model settings, and `gemini-pro-orchestrator*` picker entries (#258).
   */
  showOrchestration: boolean
  /**
   * Allow AGY's native subagent tools and header counter (default: true).
   * Set false to prohibit native subagents (`invoke_subagent`, `define_subagent`,
   * `manage_subagents`, `browser_subagent`) and hide the header subagent pill (#258).
   */
  nativeSubagents: boolean
  /** Allow AGY built-in update_steps (default true). Set false to prefer bridged DSH timeline_* tools (#468). */
  nativeUpdateSteps: boolean
  /**
   * Markdown decision quick-fill chips & `[1][2][3]` bracket option cards (default: false).
   * Opt-in because DSH's native `ask_user_question` popup (`askQuestionBridge`) already
   * handles real questions without rewriting assistant Markdown. Set true to mount
   * installDecisionChips() (#404).
   */
  showDecisionChips: boolean
  /**
   * Show the union of models supported by every enabled pool account in the
   * picker (default: false = strict single-account isolation). Opt-in so a
   * multi-account user can pick a model owned by another account and let
   * `selectAccount(family, model)` route to it automatically.
   */
  poolWideCatalog: boolean
  // ---- image generation (`dsh-agy-image` CLI, purpose:'image' adapter route) ----
  /** Chat model that drives the `generate_image` / `image-generator` call ('' = defaultModel → Gemini Helium → Gemini 4 Hydrogen → Gemini Flash, by what is discovered). */
  imageModel: string
  /** Reasoning effort for prompt planning and visual self-review (default `medium`: balanced quality and latency). */
  imageEffort: string
  /** Wall-clock cap for one image generation, including the image model (default 240s). */
  imageTimeoutMs: number
  /** Largest artifact the plugin will accept (default 20 MiB). */
  imageMaxBytes: number
  /** Copy finished images here by default ('' = leave them in agy's artifact dir). */
  imageOutputDir: string
  /** Extra attempts after a retryable image failure (default 1). */
  imageRetries: number
  // ---- `/btw` side questions ----
  /** Model used for `/btw` side questions (`''` = auto: `defaultModel` → Gemini Helium → Gemini 4 Hydrogen → Gemini Flash). */
  /** Register the `/agy-btw` side-question command at all (default true). Off needs a restart. */
  btwEnabled: boolean
  btwModel: string
  /** Reasoning effort for `/btw` side questions (default `'medium'` for balanced quality and speed). */
  btwEffort: string
  // ---- `/a*` shortcut commands ----
  /** Register the top-level `/a*` shortcut family (`/aplan`, `/agoal`, `/acmd`, …) at all (default true).
   *  `/agy` itself always stays. Off needs a restart. */
  slashCommandsEnabled: boolean
  /** Register the `/tsl` plain-language translation command (default true). Automatic and
   *  button-triggered translation keep working without it. Off needs a restart. */
  tslEnabled: boolean
  /**
   * Wake idle DSH sessions across turns when an agy `schedule` timer,
   * detached background task/subagent, or persistent ACP update finishes
   * after the turn ends.
   *
   * On by default so scheduled timers and background tasks stay consistent with
   * native agy / DSH behavior. Turn it off in Settings → Runtime controls, with
   * `/agy wakeup off`, or with `DSH_AGY_BACKGROUND_WAKEUP=0`.
   */
  backgroundWakeup: boolean
  /** Max lifetime (minutes) to retain post-turn background watches/timers (default 30). */
  backgroundWakeupTtlMinutes: number
  /** Max automatic background wakeups per session between real human turns (default 12). */
  backgroundWakeupMaxPerSession: number
  /**
   * Release an ACP turn that is only waiting on a one-shot agy `schedule` timer
   * after this many quiet seconds, so the DSH turn ends and the host wakes the
   * session itself instead of holding it open until the timer fires (issue #225).
   * Only active with `backgroundWakeup`; `0` keeps the turn open (old behaviour).
   */
  scheduleReleaseSeconds: number
  /**
   * Always preview local media inside DSH (right sidebar / lightbox) and hide
   * host OS "Open"/"Reveal" actions even on desktop/localhost. Remote browsers
   * (e.g. Cloudflare Tunnel) automatically enforce this regardless of the flag.
   */
  builtInMediaPreviewOnly: boolean
  /**
   * Intercept local media links in chat and open the agy-link lightbox/sidebar.
   * Disable to unregister video, audio and extended image sidebar previews
   * and delegate clicks to DSH's native file/sidebar handlers (issue #344).
   */
  enhanceMediaLinks: boolean
  /** Override for agy's `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`80%`, `800K`, `0.5M`, token count, or empty = default). */
  autoCompactOverride: string
  /** Global AI Credits overage toggle synced to `settings.json` (`useG1Credits`). */
  useG1Credits: boolean
  /**
   * Proactively cool down / bench a model family when cached 5h quota <= 10%
   * or weekly quota <= 5% (default: false). When off, accounts keep serving
   * until an actual upstream 429 occurs.
   */
  lowQuotaCooldown: boolean
  /** Primary auth backend: Google Pool, Pool + Key Fallback, or Gemini API Key only. */
  authMode: AuthMode
  /** Fallback order inside `pool_fallback` mode (`credits_then_key` vs `key_then_credits`). */
  poolFallbackOrder: PoolFallbackOrder
  /** Pool candidate rotation strategy (`expiry_first` vs `manual_order`). */
  poolSelectionPolicy: PoolSelectionPolicy
  /** Unified mixed priority order across OAuth accounts (`accId`) and Gemini API Keys (`gemini_key:<id>`). */
  credentialOrder: readonly string[]
  /** Optional `GOOGLE_GEMINI_BASE_URL` used when `authMode === 'gemini_api_key'` or on L3 fallback. */
  geminiBaseUrl: string
}

// The offline/signed-out lineup lives in `common/model-lineup.ts` — the single
// place that names concrete agy models. Re-exported here so the historical
// `common/types` import surface keeps working.
export { DEFAULT_FALLBACK_MODELS, type FallbackModelDef } from '../model-lineup.ts'
