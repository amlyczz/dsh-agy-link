# Configuration reference

Resolution order (highest first): `DSH_AGY_*` environment variable → runtime overrides written by `/agy` (`.dsh/agy-link/runtime-overrides.json`) → plugin entry config in the DSH profile → defaults below.

| Legend | Meaning |
| --- | --- |
| `—` | No environment variable; set it through the plugin config |

## Basics

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `DSH_AGY_ENABLED` | `true` | Master switch |
| `agyBin` | `DSH_AGY_BIN` | `''` (auto-detect) | Path to the `agy` binary |
| `extraArgs` | `DSH_AGY_EXTRA_ARGS` | `[]` | Extra argv appended to every `agy` spawn (space separated in the env var) |
| `permissionMode` | `DSH_AGY_MODE` | `skip` | `skip` / `auto` / `plan` / `accept-edits`. `DSH_AGY_SKIP_PERMISSIONS` maps `true`→`skip`, `false`→`plan` |
| `sandbox` | `DSH_AGY_SANDBOX` | `false` | Run `agy` with OS terminal sandboxing (`--sandbox`) |
| `agent` | `DSH_AGY_AGENT` | `''` (agy default) | Default custom Markdown agent name (`--agent`) |
| `agySettings` | `DSH_AGY_SETTINGS` | `''` | Inline JSON object or file path passed to `agy --settings` |
| `transport` | `DSH_AGY_TRANSPORT` | `acp` | `acp` (default) keeps one persistent `agy acp` process per account and session, so background commands, subagents and timers keep running after a turn ends and report back on their own, and per-call usage/cache metrics stay accurate. `cli` runs one-shot `agy -p` per turn (background work dies with the process); switch with `/agy transport cli` or the settings page. A pre-stream ACP failure and a no-output ACP turn fall back to `cli` automatically |
| `syncAccountCustomizations` | `DSH_AGY_SYNC_CUSTOMIZATIONS` | `true` | Mirror primary `plugins`, `skills`, `rules`, `agents`, and MCP config into isolated pool accounts (credentials/keychains never touched) |
| `macFileAuthOnly` | `DSH_AGY_MAC_FILE_AUTH_ONLY` | `false` | macOS opt-in: use file-based isolated pool credentials only and skip all `security` Keychain calls so SecurityAgent never prompts for the login keychain password; disables system-HOME primary account login/activation. Turning it off again does not re-enable accounts it disabled; re-enable them by hand |
| `respectExternalSignIn` | `DSH_AGY_RESPECT_EXTERNAL_SIGN_IN` | `true` | Preserve unrecognised external consumer standalone `agy` / Desktop sign-ins in Windows Credential Manager and the WSL disk token instead of re-asserting the saved primary over them. **Since v0.6.124 this is on by default**; set it to `false` to restore the earlier behaviour, where the saved primary was re-asserted over such a sign-in. On Windows a same-email consumer re-login of the configured primary account (rotated `refreshToken`) is adopted into the primary cache automatically instead of being treated as a conflicting external sign-in (issue #407). Non-consumer / GCP Pay-as-you-go credentials and idle/drain slot recovery are always protected, whatever this is set to. |
| `workspaceRoot` | `DSH_AGY_WORKSPACE_ROOT` | `''` (session cwd) | Workspace root passed to agy |
| `addDirs` | `DSH_AGY_ADD_DIRS` | `[]` | Extra directories always granted to `agy` (`--add-dir` / ACP `additionalDirectories`) |
| `slashCommandsEnabled` | `DSH_AGY_SLASH_COMMANDS_ENABLED` | `true` | Register the top-level `/a*` shortcut command suite (`/aplan`, `/agoal`, `/acmd`, …; `/agy` always stays; restart required) |

## Models and effort

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `defaultModel` | `DSH_AGY_DEFAULT_MODEL` | `''` (agy default) | Initial model slug |
| `defaultEffort` | `DSH_AGY_DEFAULT_EFFORT` | `high` | Initial thinking effort; the settings row and the session menu offer exactly the levels the live catalog advertises (`low` / `medium` / `high` / `xhigh` (Extra) / `max`), plus `auto` |
| `poolWideCatalog` | `DSH_AGY_POOL_WIDE_CATALOG` | `false` | Show the union of models supported by **all** enabled accounts in the picker instead of only the active account's models; `selectAccount(family, model)` then routes automatically to an account that can serve the chosen model (issue #107) |
| `hiddenModels` | `DSH_AGY_HIDDEN_MODELS` | `[]` | Slugs hidden from the model picker (comma separated). Applied **after** `selectedModels`, so it always wins |
| `selectedModels` | `DSH_AGY_SELECTED_MODELS` | `[]` | Allow-list: only these slugs appear in the model picker (comma separated). Empty means "no restriction" — every model shows. Written by the tick-list in the settings page; a deselected model still resolves for sessions already using it (issue #131) |
| `fallbackModels` | `—` | agy lineup: Gemini 4 Neon, Gemini 4 Carbon, Gemini Helium, Gemini 4 Hydrogen, Orchestrator (Neon/Carbon/Argon), Claude Opus 5.5, Claude Sonnet 5.5 | Catalog shown before `agy models` succeeds (signed out or offline); mirrors `agy models` exactly, no retired entries |
| `autoFallbackModel` | `DSH_AGY_AUTO_FALLBACK_MODEL` | `false` | Retry on a fallback model when the selected one cannot run |
| `modelsCacheTtlMs` | `—` | `300000` | Model catalog cache lifetime |

## Timeouts and scheduling

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `timeoutMs` | `DSH_AGY_TIMEOUT_MS` | `600000` | Activity watchdog timeout per turn |
| `maxTurnMinutes` | `DSH_AGY_MAX_TURN_MINUTES` | `0` | Hard wall-clock cap per turn (0 = unlimited); bounds a self-driving turn that never goes idle |
| `longToolIdleMinutes` | `DSH_AGY_LONG_TOOL_IDLE_MINUTES` | `240` | Idle budget while a tool step is open; `0` keeps `timeoutMs` so wedged tools fail fast |
| `idleGraceMinutes` | `DSH_AGY_IDLE_GRACE_MINUTES` | `10` | Grace before the `root agent idle; waiting for N background task(s)` reaper kills the agy tree; `0` disables the reaper (the activity watchdog and `maxTurnMinutes` still bound the turn) |
| `reapOrphanMcp` | `DSH_AGY_REAP_ORPHAN_MCP` | `true` | Reap MCP servers orphaned by short-lived agy probes. agy forks every server in the MCP registry for `models` / `/usage` / `--version` and does not kill them on exit, so a pool of accounts accumulates them run after run. Only processes whose parent is already dead and that have run for more than five minutes are killed; an unparseable start time never triggers a kill. The sweep runs in the deferred maintenance pass, never on the plugin-load path |
| `reapStrayAcp` | `DSH_AGY_REAP_STRAY_ACP` | `true` | Reap `agy acp` servers this plugin spawned but no longer tracks. A candidate must prove ownership: its `--log-file` must point inside this plugin's own log directory, so a sibling plugin's `agy acp` in the same DSH host (or a hand-started one) is never killed. A forgotten server still holds the credential slot and its MCP children, so the default stays on; `false` disables the reaper entirely |
| `backgroundWakeup` | `DSH_AGY_BACKGROUND_WAKEUP` | `true` | Enabled by default. When on, idle DSH sessions wake across turns when a one-shot `schedule` timer expires, a detached task/subagent finishes, or a persistent ACP session emits a background completion update. Toggle with the settings switch, `/agy wakeup on|off`, or `DSH_AGY_BACKGROUND_WAKEUP=0|1` |
| `backgroundWakeupTtlMinutes` | `DSH_AGY_BACKGROUND_WAKEUP_TTL_MINUTES` | `30` | Max window (minutes, 1–240) to keep post-turn task/subagent/ACP watches alive. One-shot `schedule` timers are not truncated by this TTL: they fire at their real delay (chunked past the 32-bit setTimeout ceiling) |
| `backgroundWakeupMaxPerSession` | `DSH_AGY_BACKGROUND_WAKEUP_MAX_PER_SESSION` | `12` | Max automatic background wakeups per session between human turns (1–100) |
| `scheduleReleaseSeconds` | `DSH_AGY_SCHEDULE_RELEASE_SECONDS` | `10` | With `backgroundWakeup` on: an ACP turn whose only pending work is a one-shot agy `schedule` timer is released after this many quiet seconds (no foreground tool open), so the DSH turn ends, new messages are not queued behind a parked cascade, and the wakeup opens a fresh turn when the timer fires (issue #225). Raise it to give the model more time for a closing sentence; `0` keeps the turn open (old behaviour) |
| `dispatchTimeoutMinutes` | `—` | `15` | Cap on waiting for the Windows credential slot before backing off and retrying; `0` waits indefinitely |
| `dispatchRetries` | `—` | `1` | Extra dispatch attempts after a credential-slot timeout |
| `parallelSameAccount` | `—` | `true` | Concurrent sessions on the credential already in the slot start without exclusivity; `false` restores full slot exclusivity |
| `maxConcurrent` | `—` | `0` (unlimited) | Cross-session cap on concurrent agy streams |
| `rateLimitPerMinute` | `DSH_AGY_RATE_LIMIT_PER_MINUTE` | `0` (off) | Admission cap on requests per minute |

## Context and metering

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `contextWindowDefault` | `DSH_AGY_CONTEXT_WINDOW` | `1048576` | Context window advertised when agy does not report one |
| `maxTokensDefault` | `DSH_AGY_MAX_TOKENS` | `65536` | Max output tokens advertised when agy does not report one |
| `forwardSystemPrompt` | `—` | `false` | Forward system instructions and the latest snapshot per producer. Resumed conversations receive changed sections after the previous turn succeeds. A sharp drop in measured context usage triggers a fresh copy of the system instructions. Oversized tool declarations travel in a read-only file so the live request fits. Toggleable in Settings -> Runtime Controls. |
| `digestMaxChars` | `—` | `8000` | Budget for the history digest sent each turn |
| `contextTransferMaxChars` | `—` | `660000` | Character cap for the transferred context block |
| `contextTransferMaxBytes` | `—` | `150000` | Byte cap for the transferred context block |
| `contextTransferFileAboveBytes` | `—` | `150000` | Files larger than this are elided in the context block |
| `contextTransferFileMaxBytes` | `—` | `2000000` | Hard cap for an inlined file |
| `promptMaxBytes` | `DSH_AGY_PROMPT_MAX_BYTES` | `150000` | Byte budget kept for one prompt (v0.6.103+; was 180000). agy's own ceiling is ~192000 and its system prompt, tool schemas and skills count against it too, so the default leaves 42 KB for them. Lower this further (min `16000`) if agy still truncates requests inside the default budget |
| `compactionMaxChars` | `—` | `800000` | Character budget for compaction input |
| `allowAuxiliary` | `—` | `true` | Allow auxiliary calls (titles, goal derivation) through the adapter |
| `userSourceKinds` | `DSH_AGY_USER_SOURCE_KINDS` | `[]` | Custom `message.source.kind` patterns (comma-separated, exact or trailing `*` wildcard) treated as real human user inputs (e.g. external IM/chat channel plugins using `plugin:*`). Overrides synthetic filtering and enables turn merging and mid-turn steer detection |
| `syntheticSourceKinds` | `DSH_AGY_SYNTHETIC_SOURCE_KINDS` | `[]` | Additional `message.source.kind` patterns (comma-separated, exact or trailing `*` wildcard) treated as synthetic harness context noise |

## Media

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `mediaDir` | `DSH_AGY_MEDIA_DIR` | `''` (plugin data dir) | Staging directory for multimodal attachments (images, PDF, audio, video) |
| `mediaTtlMs` | `DSH_AGY_MEDIA_TTL_MS` | `86400000` | Staged attachment lifetime |
| `mediaMaxBytes` | `—` | `10485760` | Per-image size cap |
| `mediaMaxFileBytes` | `DSH_AGY_MEDIA_MAX_FILE_BYTES` | `20971520` | Per-file byte cap for non-image multimodal attachments (PDF, audio, video; 20 MiB) |
| `mediaMaxImages` | `—` | `8` | Images per turn |
| `builtInMediaPreviewOnly` | `DSH_AGY_BUILTIN_MEDIA_ONLY` | `false` | Always keep local media inside DSH and hide host OS "Open" / "Show file location" fallback actions even on desktop/localhost; remote browsers enforce this automatically |

## Anthropic / Claude opt-out enforcement

The plugin enforces the repository's MITNC-1.0 policy on its own HTTP surfaces
([`src/host/mcp-anthropic-guard.ts`](../src/host/mcp-anthropic-guard.ts)). Requests whose `User-Agent`
matches Anthropic's published crawler/agent registry (`ClaudeBot`, `Claude-SearchBot`, `Claude-User`,
`Claude-Agent`, `Claude-Web`, `anthropic-ai`, `anthropicbot`, `claude-code`, `claude-cli`,
`claude-desktop`, `claude-mcp`) or whose `Signature-Agent` names Anthropic/Claude are answered with
`451 Unavailable For Legal Reasons`, `TDM-Reservation: 1`, `X-Robots-Tag: noai` and
`{"ok":false,"error":"anthropic-blocked"}` — before bearer auth on the loopback MCP bridge and before the
auth/origin guards on `/plugins/agy-link/*`. There is no configuration switch: the license is the policy.
See [NO-ANTHROPIC.md](./NO-ANTHROPIC.md).

## MCP and tools

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `askTool` | `—` | `false` | Expose the `agy_ask` delegation tool |
| `askDefaultEffort` | `DSH_AGY_ASK_DEFAULT_EFFORT` | `''` | Effort for `agy_ask` calls that name no level in `effort` or the model word (for example `low`). Applied only when the model offers that level; empty uses `defaultEffort` |
| `mcpBridge` | `DSH_AGY_MCP_BRIDGE` | `false` | Expose the current DSH model step’s tools to agy. Requires a host that supplies the 0.2.2 step tool set. Without a bound step the bridge advertises no tools. |
| `mcpSchemaDoctor` | `DSH_AGY_MCP_SCHEMA_DOCTOR` | `true` | Auto-wrap third-party `stdio` MCP servers in `agy`'s registry to repair array declarations missing `items` (independent of `mcpBridge`) |
| `mcpNativeWeb` | `DSH_AGY_MCP_NATIVE_WEB` | `false` | Set to `true` to omit DSH `web_search` and `web_fetch` from both bridge scopes, even when allowlisted. Other tools remain subject to the usual filters. Native availability depends on agy and its permissions. |
| `mcpBridgeScope` | `DSH_AGY_MCP_BRIDGE_SCOPE` | `all` | `all` exposes the admitted tools. `host-only` omits basic file and terminal tools such as `read`, `edit` and `bash`. Both respect `mcpToolAllowlist`. On DSH PTC presets the bridge projects the step's PTC program bindings via host `selectBaseRoot()`/`bindings()` while hiding and rejecting raw `run_code`. Set the scope in Settings → Runtime controls or the plugin config. |
| `mcpConfigScope` | `DSH_AGY_MCP_CONFIG_SCOPE` | `global` | `global` / `workspace` / `both` / `acp`. In `acp` mode, pass the bridge directly to each ACP session and leave on-disk MCP registries untouched. CLI fallback does not expose this bridge. |
| `mcpConfigPath` | `DSH_AGY_MCP_CONFIG_PATH` | `''` | Explicit agy MCP config path |
| `mcpToolAllowlist` | `DSH_AGY_MCP_TOOL_ALLOWLIST` | `''` | Only expose these MCP tools (comma separated) |
| `askQuestionBridge` | `DSH_AGY_ASK_QUESTION_BRIDGE` | `true` | Bridge CLI `-p` `ask_question` (`PostToolUse` hook) and MCP `ask_user_question` directly to DSH's interactive `ctx.userQuestions` UI |
| `hooksConfigPath` | `DSH_AGY_HOOKS_CONFIG_PATH` | `''` | Explicit agy `hooks.json` path (empty = `<agy home>/.gemini/config/hooks.json`) |
| `enhanceMediaLinks` | `DSH_AGY_ENHANCE_MEDIA_LINKS` | `true` | Route local image/video/audio/file links to DSH's native right sidebar and context menu (falling back to the lightbox only when no sidebar exists), and replace globe icons on un-rewritten `file://` links. Set `false` to leave links untouched and unregister agy-link’s sidebar previews for video, audio, and extended image formats (TIFF, HEIC, HEIF, AVIF). Explicit `addDirs` are always included in media/open confinement. |
| `mcpUseHostToolPolicy` | `—` | `false` | In `acp` + `host-only` bridge mode, let the live DSH step authorize its five native subagent tools. |
| `mcpAlwaysLoadMaxBytes` | `DSH_AGY_MCP_ALWAYS_LOAD_MAX_BYTES` | `0` (disabled) | Optional per-tool preload byte cap for all AGY versions. A positive value such as `600` strips the preload flag from larger declarations and preserves their schemas. |
| `mcpEagerTools` | `DSH_AGY_MCP_EAGER_TOOLS` | `''` | Comma-separated extra tool names to request eager on AGY 1.5.26+ and protect from legacy size pruning. Pins remain bounded by the 1,500-token / 5,400-byte eager caps; names that do not fit are logged and remain lazy. |
| `bootProbeEnabled` | `DSH_AGY_BOOT_PROBE_ENABLED` | `true` | Run the startup agy version/catalog probe in the background. Disable to skip startup preheating; on-demand calls still resolve the version normally. |

Scope selection takes effect when the bridge is enabled. It applies to discovery and direct calls. On legacy DSH versions it also applies to the inner tools available to PTC; include both `run_code` and the inner tools you need. On PTC hosts exposing the public `selectBaseRoot()`/`PtcToolRegistry` API, the bridge projects `bindings(agent, toolStep)` — the exact bindings pinned to the captured step — and dispatches each bridged call by wrapping `tools["<name>"](args)` into a bridge-generated `run_code` program executed with that `toolStep`, so DSH's PTC pipeline performs per-tool admission and permission checks. Raw `run_code` is still omitted and rejected, and bridge scope/allowlist and recursive-helper denylists apply to both listing and calling. Older hosts without those APIs fail closed to no PTC bindings (use standard mode there). For bridged tools that share an AGY built-in name, the prompt names the session's MCP server and requires that route.

On AGY 1.5.26 or later the bridge advertises every admitted DSH tool with its full sanitized schema. By default it requests eager loading only for mode entry points and compact core tools (`run_code`, `tool_search`, `defer_execute_tool`, `read`, `grep`, `send_message`), bounded by a 1,500-token eager preload budget, a 5,400 UTF-8 byte ceiling for the eager set, and any optional per-tool byte cap. All other tools and any eager overflow stay lazy with their full sanitized schemas intact for AGY's native `call_mcp_tool` flow.

Older or unknown AGY versions apply the 18,000-token legacy overflow guard to tools that still request preload after the per-tool cap. The bridge compresses and prunes those tools, gives priority to the PTC or Deferred entry points if essential tools overflow, and returns `503 AGY_MCP_BUDGET_EXCEEDED` if it cannot fit that fallback. The descriptor for each tool deferred by the per-tool cap remains available, subject to the AGY client's lazy-loading support.

In `acp` mode, each DSH session uses a stable `dsh-tools-<port>-<12hex>` server name. Sessions on the same account keep separate tool descriptor caches. AGY's 64-character tool-name limit includes the full server prefix, which the bridge also uses for routing hints and approvals. Registry modes use `dsh-tools-<port>`. A confirmed ACP session close removes that session's cache once its last owner releases it. On shutdown the bridge removes its port's caches from the affected AGY homes. At startup it also removes stale bridge caches for ports it can reserve on loopback, leaving running instances' caches intact.

At startup or reconnect, the bridge may initially return an empty tool list while it waits for a DSH step. When that step binds, the bridge notifies AGY to refresh the list, including when the bind overlaps the initial watcher handshake. Step changes wake waiters for the affected route and its bound process aliases. Configuration and version changes wake all routes.

An unbound `/tools` answer keeps the agy-facing shape (`tools: []`, `reason: "no-step-binding"`) and adds a read-only `diagnostic`: `{ session, registry: { count, tools: [{ name, description, inputSchema }] }, scope, allowlist }`. It projects the live registry's visible definitions for the resolved session without executing a tool, creating a route or taking a lease, and caps the payload at 256 KiB (an oversized registry drops `inputSchema`, then entries, and sets `registry.truncated: true`).

When a chat step includes host tools and either `mcpBridge` or `forwardSystemPrompt` is off, the host logs once per distinct set of tools and disabled settings. Both switches off produce an informational message. Exactly one switch off produces a warning. Each message explains how to enable the missing capability. `GET /plugins/agy-link/status` reports the most recent chat step's `bridgeDiagnostic.hostTools` and `bridgeDiagnostic.disabledSettings`. A healthy chat step clears it to `null`, except when the subagent relay is fully configured (`mcpBridge` + `mcpUseHostToolPolicy` + `acp` + `host-only`) and subagent tools are present: then `bridgeDiagnostic.approvalPresetHint` is `true` and the log warns once that the Full access preset (`approval: never`) auto-denies approval-requiring bridged calls and Auto review (`auto`) rejects synthetic bridge call IDs (`pending root call is missing or ambiguous in the session log`), because the plugin cannot read the session preset and must not report that configuration as simply healthy. Select Workspace Write (`/permission workspace-write`) to run bridged host tools. In PTC the diagnostic identifies the projected `run_code` executor. Changing either setting remains an explicit user action.

Third-party `stdio` MCP servers registered directly in `agy`'s own registry (`~/.gemini/config/mcp_config.json`) are automatically wrapped by the plugin's schema doctor to repair array declarations missing `items` that Google's validator rejects. `url`-based (HTTP/SSE) entries cannot be wrapped — remove duplicate foreign entries there and route them through DSH's MCP bridge instead.

### ACP tool approvals in DSH Desktop

In `auto` and `accept-edits` modes, agy can request DSH approval for an MCP call even when the bridge has advertised it. DSH's default Full access preset pairs an unrestricted file sandbox with `approval: never`, so actions that require user approval are automatically declined.

With `mcpUseHostToolPolicy: true`, agy can forward `subagent`, `send_message`, `wait_agent`, `list_agents`, and `list_subagent_models` from the current ACP server to DSH using a one-time relay permission. The bridge still checks its allowlist and the live step's admitted tools. The DSH executor applies its normal tool guards and approval policy before the tool runs. Other ACP tool requests follow their usual approval path. For interactive review, select an approval-enabled preset such as Workspace Write (`/permission workspace-write`).

### Headless permissions (`dsh headless`)

In non-interactive `plan` or `accept-edits` mode, directory or file reads outside the workspace can be automatically denied (`user denied permission`) because no interactive prompt can be answered. To grant narrow read access without opening arbitrary execution:

1. Back up `agy`'s effective settings file (`~/.gemini/antigravity-cli/settings.json` on verified Linux/macOS/Windows setups, preserving existing entries).
2. Append only the required narrow read rules to `permissions.allow`, for example `read_file(/path/to/dir)`.
3. Keep `plan` for read-only verification; do not add `command(...)` rules or `--dangerously-skip-permissions` solely to enable directory reads.

## Network, quota and updates

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `proxyUrl` | `DSH_AGY_PROXY_URL` | `''` | Global proxy for agy processes; per-account proxies take precedence. When empty, the ACP spawn env falls back to the detected system proxy only if it has no proxy variables at all, and appends `127.0.0.1`/`localhost`/`::1` to `NO_PROXY` (issue #409) |
| `cloudCodeUrl` | `DSH_AGY_CLOUD_CODE_URL` | `''` | Opt-in `CLOUD_CODE_URL` override for model traffic (e.g. a billion-context `/bili/` endpoint). Empty = agy's built-in upstream; an inherited `CLOUD_CODE_URL` is never deleted. Quota probes keep the default upstream |
| `printTimeout` | `DSH_AGY_PRINT_TIMEOUT` | `'4h'` | agy CLI `--print-timeout` budget (`60m` / `2h` / `3600s` / bare minutes), independent of `longToolIdleMinutes`; clamped by `maxTurnMinutes` |
| `printTimeoutMs` | `DSH_AGY_PRINT_TIMEOUT_MS` | `14400000` | Numeric fallback for `printTimeout` when it is empty or unparseable |
| `agyReaper` | `DSH_AGY_REAPER` | `true` | Reap settled/idle CLI `agy` children after a grace window; an active turn is never reclaimed |
| `agyIdleKillMs` | `DSH_AGY_IDLE_KILL_MS` | `1200000` | Idle reap budget for a silent tracked CLI child (`0` disables only the idle half; `agyReaper: false` disables the sweep) |
| `quotaPollIntervalMs` | `DSH_AGY_QUOTA_POLL_INTERVAL_MS` | `3600000` | Background quota poll interval (minimum 60 s) |
| `poolResetWaitMs` | `—` | `900000` | Upper bound on waiting for a temporarily drained pool's next quota/cooldown reset before picking an account again. The wait is abortable (Stop) and streamed into the session; a reset further away still fails the call with the real state and earliest-reset time. `0` restores the old fail-fast behavior. Auxiliary calls (title / compaction / translation) never wait |
| `quotaViaCli` | `DSH_AGY_QUOTA_VIA_CLI` | `true` | Prefer the agy CLI path for quota queries. The CLI is only spawned once the account's access token has at least two minutes of life left (refreshed up front when it does not); otherwise that round falls back to the REST quota endpoint |
| `autoWarmup` | `DSH_AGY_AUTO_WARMUP` | `false` | Opt-in weekly-quota warmup for the `agy` CLI OAuth account pool (invokes `agy --mode plan -p hi`; does not require Gemini Desktop App) |
| `warmupModels` | `DSH_AGY_WARMUP_MODELS` | `gemini-helium,claude-sonnet-5-5` | Models used for warmup probes; an account that lists no Helium is probed with `gemini-4-hydrogen`. A persisted `gemini-3.8-flash` is rewritten to `gemini-4-hydrogen` (retired 2026-11-30) |
| `warmupWindows` | `DSH_AGY_WARMUP_WINDOWS` | `'weekly'` | Target bucket windows for warmup (`weekly`, `5h`, `both`) |
| `warmupDailyTime` | `DSH_AGY_WARMUP_DAILY_TIME` | `''` | Optional daily warmup time (`HH:MM`) |
| `warmupTimezone` | `DSH_AGY_WARMUP_TIMEZONE` | `''` | IANA timezone for scheduled daily warmup |
| `warmupIntervalHours` | `DSH_AGY_WARMUP_INTERVAL_HOURS` | `0` | Periodic warmup interval in hours (`0` disables, valid `1..168`) |
| `warmupMaxProbesPerRun` | `DSH_AGY_WARMUP_MAX_PROBES` | `12` | Max probes per warmup pass (`0` = unlimited) |
| `suppressAgyAutoUpdate` | `DSH_AGY_SUPPRESS_AUTOUPDATE` | `true` on Windows, `false` elsewhere | Refresh agy's update-check timestamp before every spawn to stop the `--bg-updater` console flash chain |

## Translation (`/tsl`)

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `autoTranslate` | `DSH_AGY_AUTO_TRANSLATE` | `false` | Translate every completed turn |
| `translateModel` | `DSH_AGY_TRANSLATE_MODEL` | `gemini-helium` | Translate model, with catalog fallback (`gemini-4-hydrogen` next). A persisted `gemini-3.8-flash` is rewritten to `gemini-4-hydrogen` (retired 2026-11-30) |
| `translateEffort` | `DSH_AGY_TRANSLATE_EFFORT` | `low` | Reasoning effort for the translate model (`low` faster, `medium` / `high` more rigorous) |
| `translateTargetLanguage` | `DSH_AGY_TRANSLATE_LANG` | `中文（简体）` | Target language wording in the prompt |
| `translateDisplay` | `DSH_AGY_TRANSLATE_DISPLAY` | `'card'` | Translation presentation mode (`card` below reply or `replace`) |
| `translateMaxChars` | `—` | `8000` | Source truncation limit |
| `translateMaxTokens` | `—` | `4096` | Output token cap |
| `translateTimeoutMs` | `—` | `120000` | Per-translation timeout |
| `translateRetries` | `—` | `2` | Retries on retryable failures (account stall, empty answer) |
| `translateSkipSameModel` | `—` | `true` | Skip translation when the reply already came from the translate model |
| `translateBindConversation` | `—` | `true` | One agy conversation per DSH session, persona sent once |
| `translateMinIntervalMs` | `—` | `3000` | Minimum spacing between automatic translations |
| `tslEnabled` | `DSH_AGY_TSL_ENABLED` | `true` | Register the `/tsl` slash command (automatic and per-reply button translation still work when `false`; restart required) |

`translateModel` and `translateEffort` are also editable in **DSH Settings → Antigravity**, on the auto-translate row (two dropdowns next to the on/off control). Leaving them on their default option hands the choice back to the fallback chain above.

## Image generation (`agy_image` / `/agy image` / `dsh-agy-image`)

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `imageTool` | `DSH_AGY_IMAGE_TOOL` | `true` | Register the `agy_image` DSH tool so any DSH model can generate or edit images via Antigravity |
| `imageModel` | `DSH_AGY_IMAGE_MODEL` | (empty) | Chat model that drives the `generate_image` / `image-generator` call; empty → `defaultModel` → `gemini-helium` → `gemini-4-hydrogen` (`gemini-3.8-flash` only for a discovered catalog that predates the 2026-11-30 retirement) |
| `imageEffort` | `DSH_AGY_IMAGE_EFFORT` | `medium` | Reasoning effort for prompt planning and visual self-review (balanced quality and latency) |
| `imageTimeoutMs` | `DSH_AGY_IMAGE_TIMEOUT_MS` | `240000` | Wall-clock cap for one image generation |
| `imageMaxBytes` | `DSH_AGY_IMAGE_MAX_BYTES` | `20971520` | Largest artifact the plugin accepts (20 MiB) |
| `imageOutputDir` | `DSH_AGY_IMAGE_OUTPUT_DIR` | (empty) | Default directory to copy finished images into |
| `imageRetries` | `DSH_AGY_IMAGE_RETRIES` | `1` | Extra attempts after a retryable failure (each may pick another account) |

Image generation is exposed across three entry points — the in-chat **`agy_image`** DSH tool, the **`/agy image`** (`/agy img`) slash command, and the **`dsh-agy-image`** CLI (`image-generator` subagent steps also render as inline image preview cards):

```bash
dsh-agy-image -p "一只柴犬，扁平插画风" -a 16:9 -o ./dog.jpg
dsh-agy-image -p "把背景换成夜晚" -i ./day.png --json
```

There is no HTTP endpoint. Settings → Antigravity exposes `imageModel` / `imageEffort`, the `imageTool` toggle, and a copyable
`dsh-agy-image` command next to the translation row.

All three entry points use the plugin's real `AgyAdapter` (`ImageService` with
`purpose:'image'`), so account selection, quota cooldown/rotation, proxy, failure
classification and the retry-on-effort-refusal all come from the same code path a
normal turn uses. `--json` returns the validated artifact (`path`, `mime`,
`width`, `height`, `bytes`, `aspectRatio`, `accountId`) or a stable failure `code`.

## Side questions (`/atw`)

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `btwEnabled` | `DSH_AGY_BTW_ENABLED` | `true` | Register the `/atw` (and legacy `/agy-btw`) side-question command (restart required) |
| `btwModel` | `DSH_AGY_BTW_MODEL` | (empty) | Antigravity model for `/atw` read-only side questions; empty → `defaultModel` → Gemini Helium → Gemini 4 Hydrogen → Gemini Flash |
| `btwEffort` | `DSH_AGY_BTW_EFFORT` | `medium` | Reasoning effort for `/atw` (`medium` balanced, `low` faster, `high` deeper) |

Both are editable in **Settings → Antigravity** (in the `/atw Side Questions` card).

## Orchestrator & security options

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `orchestratorPlannerModel` | `DSH_AGY_ORCHESTRATOR_PLANNER_MODEL` | `''` | Planner model override passed via `--settings` when an Orchestrator model is active |
| `orchestratorPlannerEffort` | `DSH_AGY_ORCHESTRATOR_PLANNER_EFFORT` | `''` | Planner reasoning effort override for Orchestrator turns |
| `orchestratorExecutorModel` | `DSH_AGY_ORCHESTRATOR_EXECUTOR_MODEL` | `''` | Executor model override passed via `--settings` when an Orchestrator model is active |
| `orchestratorExecutorEffort` | `DSH_AGY_ORCHESTRATOR_EXECUTOR_EFFORT` | `''` | Executor reasoning effort override for Orchestrator turns |
| `cloakSystemPrompt` | `DSH_AGY_CLOAK_SYSTEM_PROMPT` | `true` | Replace DSH-specific wording/paths in injected prompts with neutral Antigravity phrasing |
| `auxNeutralWorkspace` | `DSH_AGY_AUX_NEUTRAL_WORKSPACE` | `true` | Run auxiliary/side-channel turns (`btw`, translation, title, compaction) in a clean neutral cwd instead of leaking the user workspace |

## Client UI visibility (issue #105)

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `showHeaderBadge` | `DSH_AGY_SHOW_HEADER_BADGE` | `true` | Show the AGY status badge in the conversation header toolbar; `false` hides it (the console dialog stays reachable from Settings). On viewports ≤ 680 px the badge label is hidden automatically, leaving the status dot |
| `showTranslateAction` | `DSH_AGY_SHOW_TRANSLATE_ACTION` | `true` | Show the per-reply "translate to plain language" button; `false` hides only that button, not the translation cards or `/tsl` |
| `showOrchestration` | `DSH_AGY_SHOW_ORCHESTRATION` | `true` | Show the Orchestration session-panel activity (falling back to the header entry on hosts without `sessionPanelActivities`), right-sidebar panel, orchestrator model settings, and `gemini-pro-orchestrator*` picker entries (#258) |
| `nativeSubagents` | `DSH_AGY_NATIVE_SUBAGENTS` | `true` | Allow AGY native subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `browser_subagent`) and header activity pill (#258) |
| `nativeUpdateSteps` | `DSH_AGY_NATIVE_UPDATE_STEPS` | `true` | Allow AGY native `update_steps` planning tool. Set to `false` (or Settings → Runtime controls → Native AGY update_steps off) to disable native `update_steps` (ACP permission denial including `skip` mode, one-time warning card) and inject a routing hint preferring bridged DSH Timeline `timeline_*` tools when `@deepseek-ai/dsh-timeline` is exposed via the bridge (#468). Default `true` leaves prompts, tools and cache hashes unchanged |
| `showDecisionChips` | `DSH_AGY_SHOW_DECISION_CHIPS` | `false` | Opt-in: inject quick-fill chips under Markdown decision/confirmation sections and `[1][2][3]` bracket option lists. Defaults to `false` because DSH's native `ask_user_question` popup (`askQuestionBridge`) already handles real questions; `false` stops the MutationObserver/scroll scanning, removes already-injected cards, and leaves native `ask_user_question` cards untouched (#404) |

All five are opt-out (only an explicit `false` hides anything), settable from **Settings → Antigravity**, and take effect on the next 3 s status poll without a reload. See `.spec/ui-visibility.md`.

## Routing, AI Credits and Gemini API Keys

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `useG1Credits` | `DSH_AGY_USE_G1_CREDITS` | `false` | Allow falling back to Antigravity AI Credits when quota buckets are depleted |
| `lowQuotaCooldown` | `DSH_AGY_LOW_QUOTA_COOLDOWN` | `false` | Proactively rotate accounts at 5h quota ≤ 10% or weekly quota ≤ 5%. Off by default so accounts keep serving until an actual 429; real family/model 429 cooldowns remain active. Applies independently to the host pool and `dsh-agy-image` CLI. |
| `authMode` | `DSH_AGY_AUTH_MODE` | `google_pool` | Primary authentication mode: Google Account Pool (`google_pool`), Pool + AI Credits / Gemini Key Waterfall (`pool_fallback`), or isolated Gemini API Key Pool (`gemini_api_key`) |
| `poolFallbackOrder` | `DSH_AGY_POOL_FALLBACK_ORDER` | `credits_then_key` | Fallback tier order inside `pool_fallback` mode: AI Credits first (`credits_then_key`) or Gemini API Key first (`key_then_credits`) |
| `poolSelectionPolicy` | `DSH_AGY_POOL_SELECTION_POLICY` | `expiry_first` | Pool candidate ordering strategy: nearest reset expiry first (`expiry_first`) or explicit list priority order (`manual_order`) |
| `credentialOrder` | `DSH_AGY_CREDENTIAL_ORDER` | `[]` | Unified mixed priority order across OAuth accounts (`accId`) and Gemini API Keys (`gemini_key:<id>`) |
| `geminiBaseUrl` | `DSH_AGY_GEMINI_BASE_URL` | `''` | Default `GOOGLE_GEMINI_BASE_URL` endpoint override for Gemini API Key runs when a key entry does not define its own |

## Gemini App (Task Mode) peer channel (Experimental, off by default)

The optional `gemini-app` peer provider is strictly decoupled from `agy` CLI and **disabled by default (`enabled: false`)** because its built-in Task Mode harness is significantly weaker than native `agy` CLI for coding workflows. Turn it on manually under **Features & UI → Experimental → Gemini App Desktop Channel**; turning it off clears `active` and hides the Gemini App cards and add-account tab. Its settings, account pool, and thread bindings live separately under `<stateDir>/gemini-app-accounts/` (`config.json`, `pool.json`, `pool.json.bak`, `session-threads.json`) and are managed via `/plugins/agy-link/gemini-app/*`.

| Key (`config.json`) | Default | Description |
| --- | --- | --- |
| `enabled` | `false` | Opt-in experimental switch enabling the `gemini-app` channel (`gemini-helium`, `gemini-4-neon`, `gemini-4-carbon`, plus legacy `gemini-4-hydrogen`) |
| `active` | `false` | The Gemini App channel currently owns the Gemini family route. Set by **设为当前** on a Gemini App card and cleared when an OAuth account is made active or the channel is switched off, so "当前使用" is never shown twice |
| `poolPolicy` | `'manual_order'` | Account selection order: `'manual_order'` or `'least_recently_used'` |
| `dispatchTimeoutMs` | `30000` | Timeout (ms) for dispatching a task into the desktop driver or remote worker |
| `slotWaitTimeoutMs` | `60000` | Timeout (ms) waiting for an identity slot lease during cross-account handoff |
| `defaultCooldownMs` | `900000` | Cooldown (ms) applied to an account on `RATE_LIMITED` / `QUOTA_EXHAUSTED` (15 min) |
| `maxConcurrentPerAccount` | `15` | Concurrent Task Mode leases allowed per active account (clamped `1..15`) |
| `taskIdleTimeoutMs` | `300000` | Idle timeout (ms) while polling native UIA turns on Windows or watching `.gemini-handoff/` files on macOS/remote (5 min) |
| `dynamicProxyPort` | `0` (ephemeral) | Optional loopback port (`127.0.0.1`) for the zero-restart HTTP/SOCKS5 dynamic proxy gateway (`0` = OS-assigned) |

- **Host platform auto-detection**: Account creation automatically selects `local-macos` on `darwin`, `local-windows` on `win32`, and `remote-worker` on `linux` (local macOS/Windows hosts can also add `remote-worker` nodes).
- **Proxy inheritance**: Leaving an account's `proxyUrl` empty inherits the plugin's `proxyUrl` or auto-detected system proxy (`detectSystemProxy()`); dedicated HTTP(S) and SOCKS5 (`socks5://` / `socks5h://`) upstreams are supported. On Windows `Gemini.exe 1.29.2+`, `--proxy-server` is blocked by Electron security checks, so proxy config uses `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` env vars plus `Config\sys_preferences.json`.
- **Route ownership**: `gemini-app` and the `agy` OAuth pool both serve the Gemini family. While `active` is true, Gemini-family turns are delegated to the desktop channel instead of spawning `agy`; the model ids stay the same, so history and model memory keep working.
- **Windows native mode**: `local-windows` runs `Gemini.exe` inside the kernel-isolated `WinSta0\DshGeminiBg` Win32 desktop (zero focus steal), persists thread bindings in `session-threads.json` with title disambiguation, and reads native thinking/steps/Markdown and `Usage limits` via pure C# 5 UIA. See [gemini-app-architecture.md](https://github.com/amlyczz/dsh-agy-link/blob/main/.spec/gemini-app-architecture.md) for current platform status and known caveats.

## Diagnostics

| Key | Environment | Default | Description |
| --- | --- | --- | --- |
| `logRetentionDays` | `DSH_AGY_LOG_RETENTION_DAYS` | `7` | Host log retention |
| `disableTelemetry` | `DSH_AGY_DISABLE_TELEMETRY` | `true` | Disable outbound telemetry |
| `autoCompactOverride` | `DSH_AGY_AUTO_COMPACT_OVERRIDE` | `''` | Override agy auto-compact threshold (`AGY_CLI_AUTO_COMPACT_OVERRIDE`, e.g. `'80%'`, `'800K'`, `'700000'`; empty = default) |
