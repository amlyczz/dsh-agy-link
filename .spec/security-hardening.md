# Security hardening invariants

Threat model: the spawned `agy` child runs untrusted model output; a prompt-injected
child, a malicious webpage open in the user's browser, or any local client that can
reach a plugin route must not be able to escalate beyond what the operator exposed.
Each invariant below is enforced in code AND covered by a regression test.

## MCP reverse bridge (`src/host/mcp-bridge.ts`, `src/host/bridge.mjs`)

- The installed reverse bridge requires a per-session route and a live DSH provider step. Its catalog uses the model-facing schemas for that step. Execution uses the originating agent, admitted tool set and cancellation signal (`exec.signal` is never omitted).
- `mcpToolAllowlist` further restricts both discovery and execution, including PTC inner tools. DSH PTC root `getAll(agent)` exposes only `run_code`, so on hosts exposing public `ToolsService.selectBaseRoot()` and `PtcToolRegistry` methods (`declaredBy`/`bindings`/`binding`), `resolveStepSchemas()` returns the step-pinned `bindings(agent, toolStep)` (never unpinned scope bindings, excluding `run_code` itself and `INTERNAL_TOOL_NAMES`), and `registryGap()` checks live `binding(name, agent, toolStep)`. Dispatch wraps each allowed binding via the existing `resolveBridgeCallTarget()` → `buildPtcCallProgram()` (`JSON.stringify` args, `tools[...]` bracket lookup, no user code) into `run_code` executed through `svc.execute` with the captured `toolStep` (and `runInInitiator`), so the host PTC `ToolExecutionPipeline` enforces per-call admission and permissions. Raw `run_code` is still omitted from `/tools` and rejected on `/call` (absent from `resolveStepSchemas` and rejected by `allows`/step checks); `mcpBridgeScope` (`host-only` `BASIC_TOOLS`) and `mcpToolAllowlist` filter both PTC discovery and `/call`, and `INTERNAL_TOOL_NAMES` (`agy_ask`, `agy_tool`, `agy_image`) are excluded from BOTH via one set. Older hosts lacking these public APIs fall back to the prior fail-closed empty projection (or native standard preset). See `test/host/mcp-bridge-toolstep.test.ts`, `test/host/mcp-bridge-ptc-bindings.test.ts`. (tests: `test/host/mcp-bridge-registry-and-agent.test.ts`, `test/integration/v02.test.ts`)
- With `mcpBridgeScope: host-only`, discovery, execution and PTC inner dispatch omit overlapping basic file and terminal tools. Prompt routing uses the same projection and explicitly qualifies collisions with AGY built-ins. The scope defaults to `all` and requires the opt-in bridge.
- `mcpNativeWeb` removes the exact DSH names `web_search` and `web_fetch` before projection, even when allowlisted. Discovery, prompt routing and dispatch use the same policy.
- Each call retains its original scope and allowlist as a ceiling. Dispatch, retries, deferred activation and nested legacy program bindings also enforce the current policy. A new step wrapper on a clean handoff does not justify replaying a completed call, even if its downstream error text mentions an unknown tool.
- Distinct DSH names that normalize to the same MCP name are disambiguated with a
  stable `__<n>` suffix, never silently dropped; `bridge.mjs` calls back by exact
  `dshName`. (test: `test/integration/v02.test.ts`)
- The bearer token is compared in constant time; request bodies are capped at
  **8 MiB** (`413`). (tests: `test/integration/v02.test.ts`)
- The stdio bridge bounds loopback HTTP response bodies to **32 MiB**, including
  chunked responses. On stdin EOF it cancels the catalog watcher and drains
  previously accepted requests and stdout writes. (test: `test/host/mcp-stdio-lifecycle.test.ts`)
- `writeMcpConfig()` writes `mcp_config.json` (which embeds `DSH_MCP_TOKEN`) atomically
  with `0600` owner-only permissions and prunes stale `dsh-tools-<deadPort>` entries left
  behind by crashed processes; `syncMcpBridge()` serializes concurrent starts;
  `registerBridgeMcpConfig()` de-duplicates `(bridge, file)` registrations idempotently
  and `teardownBridgeState()` runs all registered restores; one that fails (registry
  exists but is unreadable/unparseable, issue #379) is NOT dropped — it stays as the
  file's single pending record (duplicates for the same file+key collapse) and is
  retried on the next sync/teardown, including syncs where the bridge stays disabled
  or absent (`retryPendingBridgeRestores()` in `syncMcpBridge()`; dead-entry prune
  cannot remove the stale entry because its `DSH_MCP_PID` is the still-live host).
  Only a confirmed-missing registry may be initialised; an existing-but-unreadable
  one is preserved byte-for-byte with a warning. (tests: `test/transport/http-contract-*.test.ts`, `test/host/mcp-config-restore-retry-379.test.ts`)
- When `ctx.userQuestions` is mounted and `askQuestionBridge` is enabled, `dsh-tools-*` executes `ask_user_question` directly against `ctx.userQuestions.ask(...)` (stripping the 120s timed-mode `timeout` parameter) while still enforcing step-route binding (`noStep -> 403`) and `mcpToolAllowlist` (`!allows('ask_user_question') -> 403`). For CLI `-p` (`transport: 'cli'`), `startAskQuestionBridge()` runs an ephemeral loopback `POST /ask-question` server (`127.0.0.1:0`, constant-time 256-bit bearer token, `1 MiB` body cap) and `writeHooksConfig()` writes `<agy home>/.gemini/config/hooks.json` (`0600` owner-only, dead `--pid` pruning, byte-exact restore on teardown, internal `dsh-agy-ask-*` keys excluded from pool customization sync). (test: `test/host/user-questions-bridge.test.ts`, `test/features/ecosystem/ecosystem.test.ts`)
- **4x Schema & Budget Hardening (`src/host/mcp-schema.ts`, `src/host/bridge.mjs`)**:
  - AGY 1.5.26+ receives every tool admitted by the current step, scope and allowlist with its complete sanitized description and parameter schema. Only mode entry points and compact core tools (`run_code`, `tool_search`, `defer_execute_tool`, `read`, `grep`, `send_message`) request preload (`antigravity/alwaysLoad: true`) by default; all other native, plugin, and external `mcp__*` tools default to AGY native lazy loading (`call_mcp_tool`). Explicit `antigravity/alwaysLoad` metadata overrides the per-tool default.
  - The **1,500-token** eager preload budget (`DEFAULT_EAGER_MCP_TOKEN_BUDGET`) and the hard **5,400 UTF-8 byte** ceiling for the eager set bound modern `alwaysLoad` declarations. The optional per-tool wire-byte cap applies independently to every AGY version and preserves the complete descriptor after removing its preload request. Mode entry points take precedence over other essential tools. Eager overflow falls back to AGY native lazy loading with its full sanitized schema intact.
  - `mcpEagerTools` is an optional comma-separated pin list. On modern AGY, pinned names join the default eager set after mode entry points and remain bounded by the same token/UTF-8 caps; pins that do not fit are logged and stay lazy. On legacy AGY, pins are protected from non-core size pruning and retained through essential degradation, but the bridge still fails closed if the protected set exceeds budget. Empty pins preserve existing behavior.
  - Every computed catalog split is reported as eager/lazy/pruned names. Logs are capped at 40 names per category and emitted only when the split changes; `/status.mcpToolReport` exposes the full latest split for diagnosis. The model-facing catalog is unchanged by reporting.
  - AGY below 1.5.26 and unknown versions use the legacy 18,000-token preload budget (`DEFAULT_MCP_TOKEN_BUDGET`). The bridge compresses the tools still marked for preload after the per-tool cap, prunes the largest non-core tools, then falls back to essentials. If essentials overflow, the mode entry points are kept together when they fit. If that fallback is unavailable or over budget, `/tools` returns `503 AGY_MCP_BUDGET_EXCEEDED`. Tests: `test/host/mcp-schema.test.ts`, `test/host/mcp-toolbox.test.ts`, `test/host/mcp-always-load-cap.test.ts`.
  - Regex `pattern` constraints are converted from JS `\uXXXX` / surrogate pairs to Go RE2 `\x{...}`; RE2-incompatible lookarounds/backreferences are downgraded into `description` notes so `agy` never crashes in `"building toolbox"`.
  - `$ref` (with cycle guard), `allOf`, nullable `anyOf`/`oneOf`, `const`, empty `enum`, and item-less arrays are flattened; MCP tool results returning images are forwarded as native MCP `image` + `text` content blocks. DSH 0.3 `read_image` attachment references are resolved through the host attachment reader (with asynchronous, 20 MiB-capped disk fallback) before base64 forwarding; direct and `additionalContexts` image blocks are supported. Forwarding accepts at most 8 images / 20 MiB per call, performs at most 16 candidate attachment reads, skips known-oversized refs before I/O, and never retains rejected buffers in the per-call cache. It fails closed to text when an image cannot be read. (tests: `test/host/mcp-schema.test.ts`, `test/host/mcp-ptc.test.ts`, `test/host/mcp-bridge-image.test.ts`, `test/host/dsh-session-bridge.test.ts`)
  - **`items` 后置不变式（`enforceArrayItems`）**：`prepareMcpTools()` 在清洗之后再走一遍全树，任何 `type: "array"` 缺 `items` 一律补 `{type:"string"}`。原因：Gemini 对 function declaration 的校验是**整轮**失败——`GenerateContentRequest.tools[0].function_declarations[N].parameters.properties[args].items: missing field` 一条就让整个请求 400，而清洗器会因为 `anyOf` 合并、depth 截断、`$ref` 解析失败等路径漏掉节点。`findArraysMissingItems()` 导出为可审计的检查器。
- **Schema doctor for THIRD-PARTY MCP servers (`src/host/mcp-sanitize.ts`, `src/host/mcp-sanitize-shim.ts` → `dist/mcp-sanitize.mjs`)**:
  - The bridge sanitizer only covers tools DSH exposes through `dsh-tools-<port>`. Servers the user registers DIRECTLY in `<agy home>/.gemini/config/mcp_config.json` (godot, blender, computer-use, chrome-devtools, …) bypass it, and `agy` forwards their schemas to Google verbatim. Live consequence (2026-11-23): `godot-mcp` 3.1.0 ships 12 tools declaring `{"type":"array"}` with no `items` (`game_procedural_mesh` vertices/normals/uvs/indices, `create_script` methods, `game_call_method`/`game_emit_signal`/`game_rpc` args, five `points` tools), so **every** turn died with `400 INVALID_ARGUMENT … items: missing field` even when none of those tools was called.
  - `writeMcpConfig()` now wraps every foreign stdio entry so it launches `dist/mcp-sanitize.mjs` (a transparent stdio JSON-RPC proxy) with the original spec carried in `DSH_AGY_MCP_TARGET`; the proxy rewrites only `tools/list` results through the SAME `sanitizeMcpSchema` + `enforceArrayItems` the bridge uses, and forwards every other frame byte for byte. The proxy is spawned with the host binary plus `ELECTRON_RUN_AS_NODE=1` (issue #140 rule) and must strip that flag plus the marker env before starting the real server.
  - Wrapping is idempotent and self-describing: a stale wrapper (upgraded/moved plugin) is re-pointed at the live shim from its own env, `unwrapForeignServers()` restores the original spec, and the registry is unwrapped once the LAST `dsh-tools-*` entry leaves the file. Standalone-doctor wrappers are likewise undone on the next sync when their target leaves the configured scope (`mcpConfigScope` global|both -> workspace/acp, account set shrinks) or the shim file disappears — not only when the doctor is disabled — so teardown, scope shrink, a deleted shim, or another rewriting host never leaves `agy` pointing at a shim that no longer exists. A failed unwrap (unreadable registry) stays as one pending record per file and retries on later syncs until it settles. Entries without `command` (http/sse) and specs over `MAX_WRAPPED_SPEC_CHARS` are left untouched, and a missing shim (build not run) skips wrapping instead of breaking every server. (test: `test/host/mcp-config-restore-retry-379.test.ts`)
  - `agy` caches per-tool descriptors at `<home>/.gemini/antigravity-cli/mcp/<server>/<tool>.json` carrying the BROKEN schema, so a wrapped server's cache directory is dropped on rewrite; otherwise the 400 survives until agy happens to refresh it.
  - **独立开关 `mcpSchemaDoctor`（默认 `true`，`DSH_AGY_MCP_SCHEMA_DOCTOR`）**：即使关闭反向桥接（`mcpBridge: false`），`syncStandaloneSchemaDoctor()`（`src/host/mcp-registry.ts`）仍可独立为第三方 stdio MCP 服务器挂载与卸载 schema doctor 垫片，并在插件卸载、关闭开关、目标离开配置范围（`mcpConfigScope` 收缩）或垫片文件消失时自动还原原始配置（还原失败保留一条 pending 记录并在后续 sync 重试）；`mcpBridge: true` 时通过 `registerBridgeMcpConfig(..., cfg.mcpSchemaDoctor)` 统一控制。
  - Verification anchors: `test/host/mcp-sanitize-doctor.test.ts` (fixes the real godot shapes, end-to-end shim handshake, registry wrap/restore, cache invalidation, missing-shim fallback) plus the live probe that launches each wrapped entry through `D:\dsh\DeepSeek Harness.exe` and asserts `findArraysMissingItems` is empty for all 217 declared tools.

## One-shot `agy_ask` workspace cwd validation & file inlining (`src/host/oneshot.ts`, `src/host/oneshot-files.ts`, `src/host/commands/slash-context.ts`)

- `resolveSpawnCwd()` / `prepareOneShotCwdAndPrompt()` validate explicit `cwd` and configured `workspaceRoot` before file inlining or spawning: exact existing directories (including trailing-space names) are preserved, trimmed fallbacks are attempted only on `ENOENT`/`ENOTDIR`, and invalid non-empty paths (missing, regular file, or inaccessible) fail closed without ever falling back to host `process.cwd()`.
- Validated directories are physically canonicalized once via native OS `realpathSync.native()`, and direct `inlineFiles()` calls canonicalize `cwd` and candidate targets via `promisify(fs.realpath.native)` (avoiding Node's lexical `path.resolve()` pre-collapse on symlink + `..` paths) so spawn `cwd` and file-inlining confinement always agree on the physical directory, refusing traversal (`../` or `/etc/...`) and sensitive credential files.
- **会话工作区解析（issue #390）**：`sessionWorkspace` 优先调用 DSH 的 `workingDirectory` 服务 `get(session)`（内置 worktree 会话通过该服务切换目录而不改 `session.header.cwd`），服务缺失/异常时回落到 `session.header.cwd`；`collectSessionCwds` / `activeCwds` 同时收录实时 workingDirectory 路径与 header 路径，保证 worktree 内媒体与 `/open` 白名单生效。锚点：`test/host/session-working-directory-390.test.ts`。
- `resolveDirectoryChain()` (`resolveSessionWorkspace`) falls through stale configured `workspaceRoot` values on `ENOENT`/`ENOTDIR` to a valid session `cwd`, while non-missing errors (e.g. regular file / `EACCES`) fail closed and terminate the chain.
- Verification anchor: `test/host/oneshot-cwd.test.ts` (trailing-space dirs, fail-closed invalid `cwd`/`workspaceRoot`, stale config fallback, end-to-end spawn, and symlink + `..` physical confinement).

## Plugin HTTP routes (`src/transport/http/router.ts`, `src/transport/http/respond.ts`, `src/host/read-json-body.ts`)

- **All dynamic GET & POST routes enforce `authorizePluginRequest(req, services.connection?.())`**: only public static assets (`/assets`, `/mermaid.min.js`) are unauthenticated; `/open`, `/media`, `/embed`, and `/lease*` run their own dedicated authorization gates.
- `/status` and `/pool` mask embedded proxy credentials (`http://user:***@host`) and redact secret tokens in `agySettings`; resubmitting an unchanged masked proxy on `POST /pool/proxy` preserves the stored password without exposing it to the browser. `POST /pool/{begin-add,import,proxy}` and `POST /auth` validate proxy schemes (`http`/`https`/`socks4`/`socks5`), and `POST /auth` confines `homeDir` to managed pool directories or user home.
- `POST /config` strictly type- and range-validates every settable key before persisting to `runtime-overrides.json`.
- `/agy` sets `recordInput: false` so `/agy import <refresh_token>` and `/agy auth-code <code>` are never persisted verbatim in DSH session logs.
- Every JSON body is read through `readJsonBody()`, capped at **1 MiB**; oversized
  bodies are discarded (`strict` callers get `__invalidJson`). (test: `test/transport/http-body.test.ts`, `test/transport/security-hardening-p0.test.ts`)

## External credential-lease routes (`src/transport/http/routes/lease.ts`)

`/plugins/agy-link/lease/{acquire,renew,release}` (POST) and `/plugins/agy-link/lease`
(GET) let a local process hold the Windows credential slot and settle account state,
so they are gated more strictly than the console routes:

- **Bearer token first**: every lease route requires `Authorization: Bearer <token>`,
  where the token is a per-start 256-bit random value published only in the `0600`
  discovery file `<pool dir>/.link-endpoint.json` (owner and mode verified on POSIX).
  A missing or wrong token is **401 `unauthorized`**, decided before the origin and
  method gates and compared with `timingSafeEqual`. A lease hands out an account's
  environment and spends its quota; loopback only means "same machine".
- Cross-origin browser requests (`Origin` present and not loopback / `app://` /
  `file://`, same `isCrossOriginBlocked()` as `/media`) get **403 `cross_origin`**: a
  webpage must not be able to hold the slot or quarantine an account.
- Wrong method → **405 `method_not_allowed`**. Bodies are read strictly (malformed or
  > 1 MiB → **400 `invalid_json`**); every field is type-checked (**400
  `invalid_request`**): `holder` required, non-empty, ≤ 200 chars; ids/model ≤ 200;
  `accountDir` ≤ 4096; `ttlMs`/`waitMs` finite numbers (`waitMs` > 0, capped at 1 h;
  `ttlMs` clamped 15 s–600 s); `ok` boolean.
- The reported `error` is truncated to **8 KiB** (UTF-8 safe) before it is classified
  or stored as an account reason. `holder` is JSON-escaped before it is logged, so it
  cannot forge log lines.
- Lease ids are 128-bit `crypto.randomBytes`, never sequential; settlement requires
  the id, so only the client that acquired a lease can report its outcome.
- Every response uses the `{ ok:false, code, error }` envelope on failure. The acquire
  route's backstop deadline is `longRouteTimeout(1 h)`; the slot wait itself is bounded
  inside the registry, and a lease granted after the backstop already answered is
  released at once (no orphaned slot holder). (tests: `test/transport/lease-routes.test.ts`,
  `test/host/external-lease.test.ts`)

## `/agy doctor` report (`src/host/diagnostics.ts`)

- `redactLine()` masks: Google auth URLs, `4/` codes, `ya29.*`, `1//0…` refresh
  tokens, OIDC/JWT `id_token`, `AIza…`/`sk-…`/`GOCSPX-…` keys, credentialed proxy
  URLs, `Bearer`, and auth-carrying headers (`Authorization`/`Cookie`/`X-Api-Key`).
  (tests: `test/host/fix-review.test.ts`)
- The report is written owner-only: directory `0700`, file `0600`. (test: `test/host/doctor-perms.test.ts`)

## Image CLI (`dsh-agy-image`, `src/cli/image.ts` + `src/features/image/index.ts`)

- No HTTP surface: the image feature is a CLI only, so it adds no reachable
  plugin route.
- A result is `ok: true` only after the artifact passes the magic-byte sniff,
  dimension parsing, `imageMaxBytes` bound and (when requested) a 3% aspect-ratio
  check; a model reply alone can never claim success.
- `--out` is an explicit user path (the same privilege the user's own shell has);
  no output path is derived from model output.

## Media, Asset & Local-File Opener Routes (`src/host/media-route.ts`, `src/transport/http/routes/media.ts`)

- **Method & Cross-Origin Isolation on `/plugins/agy-link/open`**:
  - Must require **`POST`** (`405` on `GET`), so prompt-injected markdown images
    (`![x](/plugins/agy-link/open?path=...)`) can **never** trigger OS file/app execution.
  - Rejects cross-origin browser requests (`Origin` header present and not matching
    loopback `127.0.0.1` / `localhost` / `app://` / `file://`); never emits
    `Access-Control-Allow-Origin: *` on `/open` or `/media`.
- **Root Confinement & Pre-Stat Guard**:
  - When `allowedRoots` (`workspaceRoots`) are configured on `/open`, `/media`, and `/embed`,
    resolved real paths (`realpathSync`) must stay within the allowed workspace,
    staged `mediaDir`, or `agy` brain artifact directories; explicit empty `workspaceRoots: []`
    is **fail-closed** (`403`).
  - Remote UNC paths (`\\host\share` / `//host/share`, excluding local `\\wsl.localhost\`) and
    out-of-root / sensitive absolute paths are rejected **before** calling `existsSync`
    (`isDisallowedAbsoluteTarget`), eliminating both outbound Windows SMB/NTLM credential leaks
    and filesystem existence oracles.
  - `collectWorkspaceRoots()` includes `config.addDirs` and active DSH sessions' multi-folder workspace environment directories (`workspaceRegistry.environments`): directories explicitly granted to the agent for work are also valid media/open targets. This does not widen to arbitrary paths; all realpath, sensitive-file and cross-origin guards still apply.
  - `enhanceMediaLinks` (default `true`) controls client-side routing of local image/video/audio/file links to DSH's native right sidebar preview and context menu (falling back to the lightbox only when no sidebar exists), plus native file-type glyph recovery for un-rewritten `file://` links, and registration of agy-link's video/audio/extended-image sidebar preview definitions and renderers (issue #479). When `false`, the scanner leaves links untouched for DSH's native handling (issue #344) and sidebar previews unregister until re-enabled.
  - Sensitive credential files across both `SENSITIVE_PATH_RE` and `SECRET_FILE_RE`
    (`.env`, `.npmrc`, `*.pem`, `*.key`, `antigravity-oauth-token`, `.primary-credential.json`,
    `.ssh`, `Keychains`, `key4.db`) are unconditionally blocked (`403`).
  - `/open` checks `DANGEROUS_OPEN_EXTS` against **both** the raw path and `realpathSync(filePath)`
    so symlinks (`readme.txt -> payload.exe`) cannot bypass executable blocking.
- **Command-Injection-Free OS Launch (`executeOpenInSystem` & `openAccountTerminal`)**:
  - Windows PowerShell `Start-Process` passes the target path via an environment
    variable (`$env:AGY_OPEN_TARGET`), **never** interpolating user/model paths into
    double-quoted PowerShell strings where `$()` or `` ` `` execute arbitrary commands.
- **Media MIME Gate & Safe URI Decoding**:
  - `/plugins/agy-link/media` serves `image/*`, `video/*`, `audio/*`, and `.svg` only
    (with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`
    on **both 200 and 206 Partial Content** responses, plus `X-Content-Type-Options: nosniff`).
  - Malformed `file://` percent-escapes return `404` via `safeDecodeUri()`.
- **Client Toast XSS Safety (`src/client/images/lightbox.ts`)**:
  - `showToast()` writes dynamic filenames/error messages via `textContent`, never `innerHTML`.

## Stream parser (`src/host/parser.ts`)

- A single un-newline-terminated buffer is capped at `MAX_STREAM_LINE_BYTES` (8 MiB)
  and dropped as a `garbage` event, so a runaway stream cannot grow memory without
  bound. (test: `test/host/parser.test.ts`)

## Plan mode & Goal state-machine parity with DSH (issues #113, #136)

- `effectivePermissionMode(configured, dshPlanMode, isAux)` forces `plan` (`--mode plan`)
  whenever `dshPlanMode && !isAux`, preventing `--dangerously-skip-permissions` from
  writing files during a read-only planning turn. (tests: `test/common/call-context.test.ts`, `test/provider/adapter-*.test.ts`)
- **Authoritative current-turn signals**: `isPlanMode(messages, systemPrompt?, livePlanMode?)`
  checks `livePlanMode` (from `ctx.planMode` / `plan/change` / `plan/enter|exit`), trailing
  approved/rejected `exit_plan_mode` tool results, `options.system` (`plan:policy`), and only
  then the trailing `user`/`system` message — never historical tool output. (tests: `test/integration/dsh-goal.test.ts`, `test/client/phase2-client.test.ts`)
- **Explicit Plan Continuation Classification**: `classifyPlanToolContinuation(messages)`
  only short-circuits (`'dismissed'`) when the user dismissed `exit_plan_mode`. On approval or
  keep-planning feedback (`'continue'`), `buildChatPromptText()` preserves `agytc-bridge-*`
  tool-result text even on bound conversations so `agy` executes or revises the plan cleanly.
  `buildPlanExitToolCallBlock()` ensures a leading `# ` heading and uses monotonic
  `agytc-bridge-plan-<seq>` IDs excluded from `parseMirrorCallId()`. (tests: `test/integration/dsh-goal.test.ts`, `test/provider/adapter-*.test.ts`)
- **`/agy goal` 1:1 DSH GoalService parity**: `handleGoal` delegates to `ctx.goals`
  (`GoalService`: `set`, `edit`, `pause`, `resume`, `complete`, `clear`) so `activation`
  (`armed`/`disarmed`), `goal/changed` effects, and `roundsStarted` stay exact, makes
  repeated transitions idempotent no-ops, and enforces DSH `goalProjectionDefinition`
  fold invariants (including across `edit` events in `resolveSessionGoal()`). (tests: `test/integration/commands.test.ts`, `test/client/phase2-client.test.ts`)
- **The presence of `exit_plan_mode` in `options.tools` is NOT evidence of plan mode**:
  current DSH ships that tool in standard mode too. It only gates the synthetic-exit
  path, never the permission downgrade on its own.
- **A rejected exit_plan_mode is decisive**: if the trailing message contains
  `exit_plan_mode is only available in plan mode`, the session is not planning — this
  is the self-correction that stops a false positive from locking a session forever.
- **Stable active plan mode is `{ active:true, pending:false }` (issue #319)**：`resolveSessionPlanMode()` 必须返回 `pending || active`，不能把 `pending:false` 当作关闭。否则宿主 UI 显示计划模式，插件却按配置的 `skip` 启动 agy。
- **ACP plan mode is a fail-closed safety contract (issue #319)**: if `session/set_mode` cannot apply `plan`, `applyAcpSessionConfig()` throws before `session/prompt`. The plugin must never continue in an unknown or writable ACP mode while the host displays Plan Mode.
- **Goal completion bridge is marker-gated, never turn-end unconditional (issue #476)**: 在 `<goal_round>` 轮次且 `supportsGoalUpdate` 可用时，`buildPromptPlan` 在本轮 live prompt 末尾（历史摘要之前）拼接固定的 `GOAL_ROUND_COMPLETION_HINT` 协议尾注，告知 agy「工作未完成就正常结束回合且不输出标记；整个目标已验证完成才调用 `update_goal`（若暴露）或在末行单独输出 `<!-- GOAL_COMPLETE -->`」。`mapResultEvent` 仅在 `ev.ok === true`、实时 `resolveGoalContext()` 仍返回活跃目标、且 `hasGoalCompleteMarker()` 在 `ev.response` 或流式正文命中**独立成行且在围栏代码块外**的 `<!-- GOAL_COMPLETE -->` 时才合成 `update_goal(action:'complete')`（沿用 `agytc-bridge-goal-` 前缀与 `run_code`/`direct` 形态）；其余情况一律 `finish(stop)` 交由 DSH `goal-round-driver` 续跑。普通人类回合不注入尾注也不合成目标完成（tests: `test/provider/goal-completion-marker.test.ts`, `test/integration/dsh-goal.test.ts`, `test/provider/adapter-stream.test.ts`）。

## agy protobuf step parser (`src/runtime/agy/db/extract.ts`, issue #116)

- `readVarint()` uses safe floating/integer arithmetic (`val += (byte & 0x7f) * 2 ** shift`)
  with `Number.isSafeInteger` and max-shift bounds (never 32-bit signed bitwise `<<`).
- Length-delimited walkers validate `len >= 0 && len <= remainingBytes`. (test: `test/runtime/agy-db-extract.test.ts`)

## 系统打开器不得终止宿主（`src/host/media-route.ts`, issue #129）

`POST /plugins/agy-link/open` 只是便利功能，**任何失败都不得杀死 DSH 进程**。

- `spawn()` 对缺失（ENOENT）/不可执行（EACCES）是**异步** `error` 事件上报，外层 `try/catch` 抓不到；没有监听就会变成 `uncaughtException`，宿主退出（headless Linux 无 `xdg-open` 时每点一次「打开」就崩一次）。
- 所有平台分支统一走 `spawnDetachedOpener()`：在第一个 tick 之前挂上 `error` 监听再 `unref()`；同步抛错返回 `false`。
- 已知取舍：异步启动失败在 headless 主机上表现为**静默无操作**（路由没有 logger 可回报）。若要给用户明确提示，需先让路由拿到 logger；届时补测试。
- 测试：`test/transport/media-route.test.ts` 注入假 `spawn`（emit ENOENT 不外泄、同步 throw 返回 false）。

## 工作区白名单必须真的读到会话 cwd（issue #139）

`/open` 与 `/media` 的路径白名单来自 `collectWorkspaceRoots()`，其中「活跃会话 cwd」这一项由 `activeCwds()` 提供。

- DSH 的 session store 暴露 `list()` / `get(id)`，**没有 `values()`**。用 `typeof svc?.values === 'function'` 守卫一个不存在的 API，会让白名单永远为空——会话工作区内的文件全部 403（"path outside allowed workspace roots"）。
- 现在 `activeCwds()` 优先 `list()`，回退 `values()`（兼容只提供后者的宿主），按出现顺序去重 cwd；服务缺失或抛错时降级为空数组，绝不抛给请求路径。
- 新增会话服务方法时必须同步 `SessionsServiceLike` 的类型声明，不要用内联 `as { … }` 强转——类型检查是唯一能发现「调用了不存在的 API」的防线。
- 锚点：`test/host/services.test.ts`（`list()` 路径、`values()` 回退、抛错降级）。

## MCP bridge 启动命令在 Electron 宿主下必须是 Node 模式（issue #140）

`writeMcpConfig()` 生成的 `mcpServers` 条目用 `process.execPath` 作为 `command`。桌面构建里那是 **Electron 二进制**：Antigravity 每次拉起 stdio bridge 都会新开一个 Electron 实例（窗口），把焦点从 Antigravity 抢回 DSH。

- `mcpServerEntry(bridge, execPath, isElectron)` 是唯一条目构造点；`isElectron` 取自 `process.versions.electron !== undefined`。
- Electron 宿主注入 `ELECTRON_RUN_AS_NODE=1`（同一二进制以纯 Node 运行，不建窗口）；普通 Node 宿主不加该变量（`node` 会忽略它，但少一个无意义的环境项更干净）。
- 既有契约不变：`DSH_MCP_URL` / `DSH_MCP_TOKEN` / `DSH_MCP_PID` 仍在 `env` 里，`type: 'stdio'` 与 `args: [bridgeScript]` 不变。
- 锚点：`test/host/issue140-mcp-electron-env.test.ts`（Electron / 普通 Node 两种宿主）。

## MCP bridge 的工具目录与执行归属

- `/tools` 和 `/call` 都需要同一个有效的 `X-DSH-Route`。宿主从当前模型步骤取得会话、投影后的工具目录和已准入的工具集；会话名或进程 ID 不能替代路由。
  - 两个端点必须共用同一路由：只给 `/call` 路由、`/tools` 不路由，会让**注册在 preset 内的工具**（`present`、`todo_write`、`job_*`、`schedule_*`、`office_*`）在列表里完全消失，即使已加入 `mcpToolAllowlist`——调用能成功、列表却看不见，属于最难排查的一类不一致（issue #150）。
  - 仅当宿主未接入步骤解析器（`resolveStep`）时才回落到 `X-DSH-Session` → agent；已接入却无匹配步骤时目录为空，不回落。回落规则只有一处（`resolveSessionAgent()`）：先按原值查（裸子会话 key 不得改写），查不到且未带 `session-` 前缀时再试一次前缀形式。
- 仅在 `mcpConfigScope: acp` 下，同信任域且启动参数兼容的会话可共享进程。全局、工作区及 both 模式保留进程路由。会话独享服务名和稳定别名，进程不继承某个席位的路由。宿主只在当前回合授权有效时接受工具调用。
- **同机信任边界**。HMAC 阻止通过会话名推导别名。stdio 桥的环境仍含 bearer 和本会话路由。同系统用户且能执行 shell 的主体可能读取其他子进程环境并重放凭据。协议层的跨席拒绝不保证这种场景下的隔离。互不信任的席位需要独立系统用户或沙箱、独立凭据及桥实例。不得将凭据或完整路由写入诊断。
- `mcpConfigScope: acp` 使用 `dsh-tools-<port>-<12hex>` 作为会话专属服务名，避免同账号的并发会话共享工具描述缓存。工具名压缩、模型路由提示和审批都使用该名称及 64 字符上限。全局和工作区注册沿用 `dsh-tools-<port>`。缺失或无效的服务名头按 12 位会话名预留长度。`openOwnedSession` 在 `await proc.openSession()` 前通过 `AcpMcpSessionCaches.hold()` 持有打开期引用计数并在 `finally` 释放（issue #388），防止并发同缓存兄弟会话关闭时误删尚在打开中的目录；确认关闭或进程退出后清理最后一个持有者的缓存，保留其他使用者仍持有的缓存。桥关闭时清理本端口在注册目录及已用 ACP 账号目录中的缓存，启动时只清扫能够独占绑定对应回环端口的旧缓存。
- **原生第三方 MCP 工具 >64 字符可逆别名（issue #387）**：`wrapForeignServers()` 向 schema doctor wrapper 注入 `DSH_AGY_MCP_SERVER_NAME`，`sanitizeTools()` 对最终名称 `mcp_<server>_<tool>` 超过 64 字符的工具生成确定性防冲突短名（`<prefix>_<hash>`），`mcp-sanitize-shim` 在 `tools/call` 入站时透明还原原始工具名（并从子进程环境剥离内部标记变量）。
- **步骤工具集的跨版本字段名**：`system-prompt/assemble` 在 DSH 0.2.2 给的是 `toolSet`（`ResolvedToolSet`，带 `view(scope)`），0.2.3 改名为 `toolStep`（`ToolStep`，带 `declarations`）。`BridgeSteps.capture()` 必须两种都认，`tools.execute()` 的载荷也要同时带上 `toolSet` 与 `toolStep`（各自版本读自己那个字段）——只认旧字段时 capture 静默不存、步骤永不绑定、agy 进程拿不到 `DSH_MCP_ROUTE`、`/tools` 永远返回空列表（issue #260）。从 `toolStep` 适配出的 `view(scope)` 必须继续拒绝非本 agent 的 scope，不得因为改名而放宽准入边界。测试：`test/host/mcp-bridge-toolstep.test.ts`。
- **步骤租约跨回放切口必须连续绑定，且「干净接管」不得杀掉在途调用（PR #277 / issue #282）**：`agy_tool` 镜像回放期间 recording 仍存活，租约通过 `hold(rec.whenSettled())` 保持路由，直到 recording settle、回合 abort 或下一步原子接管（先 `active.set(token, step)` 再释放旧租约）。接管时**只有准入工具集真正变化才 abort 旧步骤的 `stop`**——旧 `stop` 同时驱动在途 `/call` 的执行信号，干净接管下 abort 会掐断已开始的 MCP 调用（用户与 HTTP 客户端都没取消）。租约释放分两种：`keepStepAlive`（干净接管，旧 step 的 `stop` 不 abort，仅由 `assembly.signal` 兜底）与普通释放（回合结束/收窄，abort）。
- **步骤续接先核对声明（issue #282）**：DSH 0.2.2 每个 `preStep` 都传新的 `ResolvedToolSet`，没有声明身份检查的 0.2.3 每步重包 `toolStep`；`capture()` 必须在 toolSet 仍打开时快照 `admittedNames`（排序）并以此比较，否则每个续接步骤都会误吊销租约。支持 `toolStep.declares` 的宿主按声明身份核验。同名替换后旧步骤失效，目录返回 `no-step-binding` 等待新步骤。
- **首次绑定与回放共用回合身份**。宿主在租约 bind 后、异步排队前签发仅凭对象身份可查的回执，关联桥实例、原路由、agent 和组装信号。描述符及首绑都使用该回执，不能从瞬时工具列表反推身份。回执不携带可执行权限。工具集合暂缺时仅已证实的本回合授权可有界等待，恢复后重核原 grant 和当前声明。无权或撤权时 `/tools` 返回 200 空目录和 `no-step-binding`，`/call` 直接 403，不等待下一次绑定。测试见 `test/host/mcp-bridge-acp-replay.test.ts`。
- **同一 ACP 回合内的步骤间空窗等待（issue #464）**：`TurnOwner.valid()` 绑定 `assembly.signal`（回合信号未中止、`agent` 当前 assembly 仍为该信号且路由 token 未被替换），在当前模型步骤 `step/end` 或租约释放后、下一个模型步骤 `bind()` 前的重放窗口内保持有效，不随 `active` 步骤表项删除而失效。`mcpConfigScope: acp` 的会话描述符继续向 stdio 桥传 `DSH_MCP_STEP_WAIT_MS=0`（禁止 stdio 客户端跨重试自行借用路由）；所有等待集中在宿主侧按 `grant()` 钉选，未显式设置 `callRebindWaitMs` 时默认预算为 `ACP_GRANT_STEP_WAIT_MS`（30s，`src/common/timeouts.ts`），`waitForToolChange` 在 `pending` 守卫下按 500ms 分片复核，保证 `grant()` 因回合结束/中止失效时立即退出且不借用后续回合。锚点：`test/host/mcp-bridge-acp-grant-wait-464.test.ts`（真实拉起 `bridge.mjs` 跨 1.8s 重放窗口调用、直接 `/call`、回合中止后绝不落到新回合）。
- **DSH 0.2.2 的 `toolSet.dispose()` 窗口必须读作瞬态 `no-step-binding`（issue #282）**：`step/end` 会先 dispose toolSet，下一个 `preStep` 才 capture 新集合；这期间 `BridgeSteps.resolve()` 若仍返回旧 step，`/tools` 会给出 `[run_code]` 却没有 `reason: no-step-binding`，`bridge.mjs` 因此跳过 `/tools/wait` 并报 `unknown tool`。`resolve()` 对「无 `toolStep` 且快照非空但 `view(agent)` 为空」的步骤返回 `undefined`，让客户端在 `/tools/wait` 上等重新绑定。锚点：`test/host/mcp-bridge-replay-lease.test.ts`（含在途 `/call` 跨接管完成的端到端用例）。
- `/tools` 的成功响应始终包含当前 `epoch`。若 stdio 的 `tools/list` 曾观察到 `no-step-binding`，首次绑定后发送 `notifications/tools/list_changed`，即使旧的空目录响应晚于 `/tools/wait` 首次拿到绑定后的 epoch，空响应也会触发一次即时核对。测试：`test/host/mcp-bridge-tools-changed.test.ts`。
- `/tools`、`/tools/version`、`/tools/wait` 和 `/call` 的等待都使用请求的原始 route。步骤绑定与结束唤醒该路由及其当前关联的进程和会话别名，别名重绑或撤销立即唤醒该别名的等待者，配置和版本变更才会唤醒全部会话。长轮询总上限为 512，每个 route（含空路由）上限为 8。桥接保留最多 1,024 条路由 epoch，优先淘汰最久未使用且没有活跃等待者的条目。被淘汰路由的下一次请求会看到更新的 epoch，从而重新核对工具列表。
- 测试见 `test/host/mcp-bridge-registry-and-agent.test.ts` 与 `test/features/acp/acp-pool-idle.test.ts`。

## `--mode auto`、`--sandbox` 与斜杠命令写入边界

- `PermissionMode` 新增 `'auto'`（`--mode auto`，仅高危动作由 `agy` 安全检查询问），保留 `'skip' | 'auto' | 'accept-edits' | 'plan'`，在 `/config` 与 `/agy mode` 均做白名单校验；`sandbox`（`--sandbox` / `DSH_AGY_SANDBOX`）为进程隔离提供 OS 级终端沙箱，保护 `~/.ssh` 与凭据目录。
- `/agy learn --apply`（`src/host/commands/slash-bridge.ts`）强制 `--json-schema` 约束 `kind: 'skill' | 'rule'` 与严格正则 `^[a-z0-9][a-z0-9-]{0,63}$`，并通过 `resolve(workspaceRoot, '.agents', ...)` 前缀校验阻止任何目录穿越写入工作区 `.agents/` 之外。（测试：`test/features/image/slash-bridge-and-image-tool.test.ts`）

## Generative UI 沙箱化 HTML 微件投递（`/plugins/agy-link/embed`, `src/host/embed-route.ts`）

- 仅允许 `.html` / `.htm` 正规文件，大小上限 **2 MiB**（超限返回 `413`），经 `authorizePluginRequest(req, connection)` 强制对齐 DSH 鉴权与跨站隔离，并默认不包含 `~/Downloads` 与 `os.tmpdir()`。
- 响应强制 `Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff` 及严格 CSP（含 `default-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; script-src 'unsafe-inline' https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js`），直接顶层访问也处于不透明源隔离态。
- 注入的 `postMessage` 桥接脚本对 `id` 参数做 `[a-zA-Z0-9_-]{1,64}` 清洗，前端渲染于 `<iframe sandbox="allow-scripts">` 且校验证 `ev.source === frame.contentWindow`。（测试：`test/transport/http-contract-*.test.ts`, `test/transport/security-hardening-p0.test.ts`, `test/client/extended-ui-and-embed.test.ts`）

## 多账号定制生态白名单同步（`src/features/ecosystem/sync.ts`, `inventory.ts`）

- 只按显式白名单从主账号 `~/.gemini/config` 同步 `plugins/`、`skills/`、`rules/`、`agents/` 与允许配置文件；**永不触碰**凭据、日志、对话或 Keychain。
- 显式拒绝敏感文件名（`.env*`、`antigravity-oauth-token*`、`.primary-credential.json`、`id_rsa`、`id_ed25519`、`*.pem`、`*.key`），并拒绝指向 `primaryHome` 之外的符号链接。
- `mergeMcpConfig()` 同步主账号其余 MCP 服务器时**严格保留目标账号自身的 `dsh-tools` 反向桥接配置**；`EcosystemService.setPluginEnabled()` 校验 `pluginId` 拒绝路径穿越；`inspectEcosystem()` 对 HTTP MCP URL 中的用户名/密码做脱敏。（测试：`test/features/ecosystem/ecosystem.test.ts`）

## 系统打开器只接受确实存在的目标（PR #159）

Windows 的 `explorer.exe /select,<路径>` 对**不存在的路径不报错**，而是打开桌面文件夹。因此把陈旧路径交给它，用户看到的是「插件莫名打开了我的桌面」。

- `executeOpenInSystem()` 必须先 `existsSync(targetPath)`，缺失就直接返回 `{ ok:false, error:'target does not exist: …' }`，绝不下发打开请求。
- 打开器（`spawnDetachedOpener`）必须可通过参数注入：测试只能用假打开器，**不得**在开发者机器上真的启动 Explorer/Finder/xdg-open（历史测试因为临时目录在 `finally` 被删，导致每次跑测试都会弹出窗口）。
- 锚点：`test/transport/media-route.test.ts`（缺失目标不下发、注入假打开器）。

## ACP 审批委派与 CloudCode 端点覆盖（2026-12-05）

- **`mcpUseHostToolPolicy`（默认 false）**：仅在 `mcpBridge && mcpConfigScope === 'acp' && mcpBridgeScope === 'host-only'` 时生效；对仍匹配本桥回合回执、当前存活且未中止的 step、匹配的 session、以及 `step.toolSet.view(agent)` 中真实声明的 5 个 DSH 原生子代理工具，向 agy 返回一次 `allow_once`，把执行授权交给 DSH executor（其工具守卫、审批策略与沙箱仍是权威）。文件/终端/第三方 MCP 工具仍走原 ACP 审批路径。拒绝会被归因到对应工具卡并保留原始 AGY 错误。
- **`cloudCodeUrl`（默认空）**：作为 `CLOUD_CODE_URL` 注入 agy 子进程（模型流量，含 oneshot），用于把请求指向 bili 等兼容端点。空值**不删除**启动环境已有的 `CLOUD_CODE_URL`（那是文档化的透传用法）；quota 探测不注入该变量，避免把配额读取也重定向。`/agy doctor` 会打印生效端点（凭据脱敏）。
- 锚点：`test/features/acp/host-tool-approval.test.ts`、`test/features/acp/session-mcp.test.ts`、`test/runtime/account-env.test.ts`。

## DSH 0.3 registry check

Run `node --experimental-transform-types scripts/check-dsh-03.mjs /path/to/host` with a separate host directory containing `node_modules` for DSH 0.3.0-alpha.1. The check uses the published Cordis context, tools service, tool step, native registry and PTC registry. The test owns a local loopback bridge and uses an inert program runtime.
