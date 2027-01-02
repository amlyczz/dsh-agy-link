# Changelog

## 0.6.214 (2027-01-02)

### English

- **Fix(client,media): make sidebar video/audio/extended-image previewers follow the `enhanceMediaLinks` toggle (PR #480, closes #479, thanks @IdLeoO).** Previously turning off **Enhance local media links** left agy-link's sidebar document preview definitions and renderers registered, so MP4s could still default to agy-link's "video preview" alongside other installed previewers (notably confusing in SSH workspaces). `sidebar-preview.ts` now tracks `enhanceMediaLinks` from the shared status snapshot (`getStatusSnapshot`/`subscribeStatusSnapshot`) via an idempotent `followMediaSetting` helper: disabling the toggle unregisters all three preview definitions and their `sidebar.right.tab.document` renderers, re-enabling restores them without duplicate registrations, and unmount/disposal unsubscribes cleanly. Defaults to enabled; chat-link handling behavior and renderer code are unchanged.

### 中文

- **修复(client,media)：让侧栏视频、音频和扩展图片预览器遵循「增强本地媒体链接」（`enhanceMediaLinks`）开关（PR #480，关闭 #479，感谢 @IdLeoO）。** 此前关闭「增强本地媒体链接」后，agy-link 的侧栏预览定义与渲染器仍保持注册，打开 MP4 时仍可能默认选用 agy-link 的视频预览器（与已安装的其他播放器竞争，SSH 工作区下尤为明显）。现在 `sidebar-preview.ts` 通过共享状态快照（`getStatusSnapshot`/`subscribeStatusSnapshot`）用幂等的 `followMediaSetting` 实时跟随该开关：关闭即注销全部 3 个预览定义与 `sidebar.right.tab.document` 渲染组件，重新开启恢复注册且不重复叠加，卸载时干净退订。默认仍开启；聊天链接处理逻辑本身不变。

## 0.6.213 (2027-01-02)

### English

- **Feat(mcp-bridge,ptc): expose authorized PTC step bindings to AGY via host-wrapped single-tool calls while keeping raw `run_code` blocked (issue #478).** On DSH PTC presets (DSH 0.3+/0.4), the root registry declares only `run_code` and the step's real tools are program bindings, so previously the reverse MCP bridge projected zero tools to AGY (SSHManager, Notion MCP, etc. were undiscoverable). Now:
  - `resolveStepSchemas()` reads the captured step's pinned bindings via public `ToolsService.selectBaseRoot()` and `PtcToolRegistry.declaredBy()`/`bindings(agent, toolStep)` (the same binding set rendered into `<tools:sdk>` for the model), never unpinned scope bindings. Older hosts lacking those public APIs fail closed to the prior projection.
  - Bridged calls reuse `resolveBridgeCallTarget()` → `buildPtcCallProgram()` to wrap `tools["<binding>"](JSON args)` into a single-purpose `run_code` program executed via `tools.execute` with the captured `toolStep` and `runInInitiator`, so the host PTC `ToolExecutionPipeline` enforces per-call binding admission and DSH permission/approval checks. Arguments are serialized with `JSON.stringify` (no code injection).
  - Raw `run_code` remains omitted from `/tools` and rejected on `/call`; `mcpBridgeScope` (`host-only` basic-tool filter), `mcpToolAllowlist`, and the `INTERNAL_TOOL_NAMES` denylist (`agy_ask`, `agy_tool`, `agy_image`) apply to both PTC discovery and dispatch; `registryGap` and `routingTools` (prompt routing hint) share the same projection.

### 中文

- **新增(mcp-bridge,ptc)：通过宿主包装的单工具调用向 AGY 暴露当前步骤已授权的 PTC 工具绑定，同时继续禁止原始 `run_code`（issue #478）。** 在 DSH PTC 预设（DSH 0.3+/0.4）下，根注册表只声明 `run_code`，真正的工具是该步骤的程序内绑定（program bindings），此前反向 MCP 桥在 PTC 下向 AGY 投影 0 个工具（无法发现或调用 SSHManager、Notion MCP 等已授权工具）。现在：
  - `resolveStepSchemas()` 通过公开接口 `ToolsService.selectBaseRoot()` 与 `PtcToolRegistry.declaredBy()`/`bindings(agent, toolStep)` 读取**当前捕获步骤已固定**的绑定 schema（与渲染给模型的 `<tools:sdk>` 同源，绝不包含未钉到本步骤的作用域绑定）；较旧、未提供这些公开接口的宿主安全回退为原有投影。
  - 桥接调用复用 `resolveBridgeCallTarget()` → `buildPtcCallProgram()`，将 `tools["<绑定名>"](JSON 参数)` 包装成单一用途的 `run_code` 程序，携带原 `toolStep` 并通过 `runInInitiator` 经 `tools.execute` 交给宿主 PTC 执行管线执行，由宿主逐工具做准入与权限/审批检查；参数以 `JSON.stringify` 序列化，杜绝代码注入。
  - 原始 `run_code` 依然不在 `/tools` 暴露且在 `/call` 拒绝；`mcpBridgeScope`（`host-only` 基础工具过滤）、`mcpToolAllowlist` 与 `INTERNAL_TOOL_NAMES` 递归黑名单（`agy_ask`、`agy_tool`、`agy_image`）对发现与调用同时生效；`registryGap` 与提示词路由 `routingTools` 共用同一投影。

## 0.6.212 (2027-01-01)

### English

- **Fix(goal,provider): stop auto-completing DSH goals on partial-progress or failed turns; gate `update_goal` synthesis on an explicit marker (issue #476).** Previously `mapResultEvent` synthesized `update_goal(action: 'complete')` at the end of every `<goal_round>` turn whenever `supportsGoalUpdate` and an active goal were present — including `ev.ok === false` envelopes with a non-empty response and replies that explicitly left work for the next round, prematurely killing multi-round goals driven by `@deepseek-ai/dsh-goal-round-driver`. Now:
  - Only `ev.ok === true` turns whose output (`response` or streamed text) contains a standalone `<!-- GOAL_COMPLETE -->` HTML-comment line outside fenced code blocks emit synthetic `update_goal(complete)` (still using the live revision and `direct`/`run_code` bridge shape, and still skipped if the goal was already transitioned mid-turn via MCP). Unmarked rounds finish normally with `finish(stop)` so DSH's round driver keeps driving active goals.
  - Goal-round live prompts (only when `update_goal` bridge support is active) append a fixed, deterministic `GOAL_ROUND_COMPLETION_HINT` explaining the marker protocol, placed before any history digest and leaving prior conversation prefixes byte-identical for KV-cache hits. Teaching agy the marker avoids re-introducing the #233 no-marker infinite goal loop while eliminating premature completion. Ordinary human turns never receive the hint or synthesize goal completions. `<!-- GOAL_COMPLETE -->` is an HTML comment, so it stays invisible in rendered Markdown.

### 中文

- **修复(goal,provider)：不再对阶段汇报或失败回合自动完成 DSH 目标，`update_goal` 代调改为显式完成标记门控（issue #476）。** 此前 `mapResultEvent` 只要发现 `supportsGoalUpdate` 且存在活跃目标，就在每个 `<goal_round>` 回合结束时无条件合成 `update_goal(action: 'complete')`——即使回合 `ev.ok === false`（只要 `response` 非空）或模型明确说明「工作未完成、保持目标活跃」，导致 `@deepseek-ai/dsh-goal-round-driver` 多轮目标被提前强制完结。现在：
  - 仅当 `ev.ok === true` 且输出（`response` 或流式正文）在围栏代码块之外含有**独立成行**的 `<!-- GOAL_COMPLETE -->` HTML 注释标记时，才合成 `update_goal(complete)`（继续使用实时 revision 与 `direct`/`run_code` 形态；若回合中已通过 MCP 变更目标状态仍跳过）。无标记回合正常以 `finish(stop)` 结束，交给 DSH 驱动器继续推进活跃目标。
  - 在 `<goal_round>` 轮次且 `update_goal` 桥接可用时，向本轮实时提示词尾部（历史摘要之前）拼接固定常量 `GOAL_ROUND_COMPLETION_HINT` 说明标记协议，不改动历史消息字节，保持上游 KV 缓存前缀命中。通过「教会 agy 标记协议」既消除了误完成，又避免了 #233 无标记导致的空轮死循环。普通人类回合不注入该尾注、不合成目标完成；`<!-- GOAL_COMPLETE -->` 为 HTML 注释，在 Markdown 渲染中不可见。

## 0.6.211 (2026-12-31)

### English

- **Feat(client,orchestration): render the 编排 entry as a DSH session-panel activity instead of a duplicate header pill (PR #475, thanks @elexstra).** On hosts exposing `sessionPanelActivities`, register `agy-orchestration` (order 210, after native subagents) and its `conversation.session.panel.activity.icon` island glyph: while an agy turn is live or an agy subagent is running, the session island shows the 编排 icon/count and the panel lists the active seat (tokens/calls) plus running agy subagent rows that navigate to the 编排 right-sidebar tab. Hosts without `sessionPanelActivities` keep the fallback header chip (and regain it automatically if the activity unregisters). `showOrchestration=false` or a missing right sidebar hides the activity and stops `/orchestration` polling (issue #269); non-React `orchestrationSnapshotSource(sessionId)` shares ETag/polling state with `useOrchestration`, which also stops polling when its tab is closed or disabled. Reasoning output and PTC mapping are unchanged.

### 中文

- **新增(client,orchestration)：将「编排」入口合并为 DSH 会话面板活动，替代重复的会话头胶囊（PR #475，感谢 @elexstra）。** 在提供 `sessionPanelActivities` 的宿主上注册 `agy-orchestration` 活动（order 210，排在原生子代理之后）及 `conversation.session.panel.activity.icon` 会话岛图标：当 AGY 回合处于 live 或存在运行中的 AGY 子代理时，会话岛显示编排图标与运行计数，活动分栏列出当前活跃席位（含调用数/token）与运行中的子代理行，点击可打开右侧「编排」页。旧宿主自动回退保留原头部按钮（活动注销后也会自动恢复）。`showOrchestration=false` 或无右侧栏时不显示该活动且不轮询 `/orchestration`（issue #269）；非 React 的 `orchestrationSnapshotSource(sessionId)` 与 `useOrchestration` 复用同一 ETag/轮询状态，`useOrchestration` 在关闭/禁用页签时同样停止轮询。不改动 reasoning 输出与 PTC 映射。

## 0.6.210 (2026-12-31)

### English

- **Fix(acp,bg-hold): stop premature async-hold turn closure on log-first completions, running-task heartbeats and server-restart notices (PR #474, thanks @running-syh).**
  - **Causal barrier on already-resolved completions:** when `tasks/task-N.log` or `messages/*.json` completes a task slightly before `transcript.jsonl` flushes its `SYSTEM_MESSAGE`, `isAlreadyResolvedCompletionMessage()` now still advances `lastCausalBoundaryIdx` and `lastCompletionAtMs`, preventing an earlier pre-wait `PLANNER_RESPONSE` from being emitted as a stale post-completion reply and closing the DSH turn early.
  - **Lagged & pending-work `PLANNER_RESPONSE` guard:** skip no-tool planner entries whose `createdAtMs` predates the latest completion by >2.5s, and never promote no-tool `PLANNER_RESPONSE` entries to `lastFinalPlannerSeq` while `hasPendingWork()` is still true.
  - **Heartbeat protection:** ignore `NotificationTimeoutSeconds` still-running heartbeats (`isStillRunningHeartbeat`) in both transcript `SYSTEM_MESSAGE` and brain `messages/*.json` scans (genuine `Task id ".../task-N" finished` results still count even when stdout quotes the heartbeat text).
  - **Non-sticky restart latch:** clear `serverRestarted` whenever fresh async work (task, subagent, swarm, schedule) is registered later in the same turn so newly spawned work after an earlier restart notice is still held.

### 中文

- **修复(acp,bg-hold)：修复日志先落盘完成、“仍在运行”心跳与重启通知导致的 async-hold 提前关回合竞态（PR #474，感谢 @running-syh）。**
  - **已结算完成消息的因果屏障**：当 `tasks/task-N.log` 或 `messages/*.json` 先于 `transcript.jsonl` 的 `SYSTEM_MESSAGE` 将任务标为完成后，`isAlreadyResolvedCompletionMessage()` 仍推进 `lastCausalBoundaryIdx` 与 `lastCompletionAtMs`，阻止更早的等待前 `PLANNER_RESPONSE` 被当作完成后的新回复合成并提前关闭 DSH 回合。
  - **滞后及任务在跑时的 `PLANNER_RESPONSE` 防护**：跳过 `createdAtMs` 早于最近完成时间 2.5s 以上的无工具规划条目，并在 `hasPendingWork()` 仍为真时不将无工具 `PLANNER_RESPONSE` 提升为最终回复（`lastFinalPlannerSeq`）。
  - **心跳不误判完成**：在 transcript `SYSTEM_MESSAGE` 与 brain `messages/*.json` 两条扫描路径中均忽略 `NotificationTimeoutSeconds` 运行中心跳（`isStillRunningHeartbeat`），而带正式 `Task id ".../task-N" finished` 标记的真实完成结果即使引用了心跳文本仍正常生效。
  - **重启标志非粘滞化**：同一回合内收到历史重启通知后，若后续新登记了任务/子代理/swarm/定时器等异步工作则重置 `serverRestarted = false`，保证新派生的后台任务仍能被正常保持等待。

## 0.6.209 (2026-12-31)

### English

- **Fix(client,media): recover rewritten media-route images that hit loopback 401 before origin rewrite and rewrite origins ahead of the scan debounce (PR #472, thanks @davidLi17).** Recognize `/plugins/agy-link/media?path=...` URLs (loopback absolute and relative forms, strict pathname check) in failed-image alt-span matching and match by `rawTarget`/`target` when `alt` is empty so multi-image replies recover the right image via the current origin's media route; call `rewriteMediaOrigins(getOrigin())` immediately inside the batched body-mutation callback before the 100 ms image scan debounce (preserving `isInteractionLocked()` gating and `data-agy-origin-rewritten` idempotency).

### 中文

- **修复(client,media)：恢复在来源改写前撞上回环 401 的已改写图片，并在扫描防抖前即时改写回环来源（PR #472，感谢 @davidLi17）。** 失败图片 alt 文本匹配现在支持 `/plugins/agy-link/media?path=...` 路由 URL（回环绝对与相对路径，严格校验 pathname），并在 `alt` 为空时按 `rawTarget`/`target` 匹配避免多图回复错位，统一通过当前源受控媒体路由恢复；在合并后的 DOM 变更回调中先执行 `rewriteMediaOrigins(getOrigin())` 再进入 100ms 图片扫描防抖（保留 `isInteractionLocked()` 门禁与 `data-agy-origin-rewritten` 幂等标记）。

## 0.6.208 (2026-12-30)

### English

- **Fix(provider,host): preserve cross-session peer notices (`plugin:dsh-interconnect` `notice` and `session-message` `relay`) and separate them from human authorization (issue #469, PR #470, thanks @CaFeZn).** Keep peer sender metadata and body across standard prompts, ACP mid-turn steer/rebuild, digests/compaction, and Gemini App prompts as escaped, quoted data (`not user authorization`), preventing older human prompts from being replayed while keeping peer input excluded from `userSourceKinds` wildcards, goal detection, plan decisions, and compaction checkpoints.
- **Feat(client,config): add `forwardSystemPrompt` toggle in Settings → Runtime Controls GUI (issue #471, thanks @Saki-chan99).** Allowlist `forwardSystemPrompt` as a boolean in `/config`, expose it in `/status` (covered by ETag) and `StatusPayload`, render the toggle row in `RuntimeControlsSection`, add 4-locale copy (`zh`, `en`, `es`, `pt-BR`), and note it in `docs/CONFIGURATION.md`. Default stays `false`.
- **Perf(span,provider,test): fix two post-result settlement races, eliminate redundant step-field DB retries, apply 80/20 test-suite optimization, and prune low-value source-grep tests.** Wait up to 3.5s in `tryResumeContinuation` when a run already received a non-consumable `result` before `finalizeAttempt` settles (preventing missed post-tool failover); eagerly persist acknowledged `systemWatermarks` in `persistBindingOnResult` on confirmed `ok: true` results (preventing redundant snapshot resends on rapid follow-up turns). Check `findConversationDb()` before entering `stepFieldRetry`, key pending thought lookups by `stepKey`, and skip same-event re-probing in `src/provider/span.ts`. Add `scripts/run-tests.mjs` (bounded concurrency + persistent `NODE_COMPILE_CACHE`, preserving full per-file process isolation and 85/80/80 coverage thresholds), add in-process `fake-agy` mirror (`test/helpers/fake-agy-inproc.ts` via `__setAgyProcessSpawnerForTest`, keeping a real OS spawn smoke test), run `lint-ratchets.test.ts` directly in-process via exported gate runners (with `.d.mts` declarations and raw-text pre-filters in `check-hygiene.mjs`), collapse `agy-db-extract.test.ts` to 1 bounded subprocess, trim/parallelize `mcp-bridge` and async suites with `waitUntil`, delete 4 zero-import/source-grep test files (migrating `translateOr` and English-ASCII checks into `client-i18n.test.ts`), and document speed/value anti-patterns in `.spec/testing.md`.

### 中文

- **修复(provider,host)：保留跨会话代理来信（`plugin:dsh-interconnect` `notice` 与 `session-message` `relay`），并与当前用户授权严格隔离（issue #469，PR #470，感谢 @CaFeZn）。** 在普通提示、ACP 实时介入与重建、历史摘要/压缩及 Gemini App 提示中保留发送方与正文，作为转义后的引用数据传递（显式标注非用户授权），避免回退重放上一条用户输入；同时禁止其被 `userSourceKinds` 通配符提升为人类输入，也不得参与 goal 推断、计划审批或压缩检查点。
- **新特性(client,config)：在设置 → 运行时控制 GUI 中增加 `forwardSystemPrompt` 开关（issue #471，感谢 @Saki-chan99）。** 在 `/config` 放行布尔校验、`/status` 透传（纳入 ETag）并同步 `StatusPayload`、在 `RuntimeControlsSection` 渲染开关行、补齐 `zh`/`en`/`es`/`pt-BR` 四语言文案，并更新 `docs/CONFIGURATION.md` 说明。默认仍为 `false`。
- **性能与修复(span,provider,test)：修复两处结果落地竞态，消除 `span.ts` 在无 DB 或流式阶段对 `stepFieldRetry` 的冗余睡眠重试，按二八原则全面优化测试套件并精简低价值测试。** 在 `tryResumeContinuation` 中遇到已收到非可用 `result` 但尚未 settle 的运行等待最多 3.5s（修复工具后续错误跳过故障转移）；在 `persistBindingOnResult` 收到 `ok: true` 结果时同步写入已确认的 `systemWatermarks`（防止紧接着的下一轮重发快照）。调用 `stepFieldRetry` 前先判断 `findConversationDb()`，待补思维步骤改为按 `stepKey` 聚合且跳过同事件重复探测；新增 `scripts/run-tests.mjs`（有界并行 + `NODE_COMPILE_CACHE` 持久化编译缓存，保留单文件进程隔离与 85/80/80 覆盖率阈值），新增 `test/helpers/fake-agy-inproc.ts` 进程内镜像（通过 `__setAgyProcessSpawnerForTest`，并在 `adapter-stream.test.ts` 保留 1 条真实子进程冒烟测试），`lint-ratchets.test.ts` 改为进程内直调门禁脚本（补齐 `.d.mts` 声明并在 `check-hygiene.mjs` 增加正则预过滤），`agy-db-extract.test.ts` 合并为单子进程，精简并并行化 `mcp-bridge` 等慢异步测试（改用 `waitUntil`），删除 4 个低价值源码正则测试（将 `translateOr` 与英文 ASCII 校验迁入 `client-i18n.test.ts`），并在 `.spec/testing.md` 写入速度与价值红线。

## 0.6.207 (2026-12-30)

### English

- **Feat(config,bridge): add opt-out `nativeUpdateSteps` switch to prefer DSH Timeline (`timeline_*`) over native AGY `update_steps` (issue #468, thanks @TZHCODY).** Default stays `true` (zero change to prompt bytes, tool behavior, or upstream cache hashes). Setting `nativeUpdateSteps: false` (via Settings → Runtime controls → *Native AGY update_steps*, HTTP `/config`, plugin config, or `DSH_AGY_NATIVE_UPDATE_STEPS=false`) injects a concise `timeline_*` routing directive on non-aux turns, denies unprefixed native `update_steps` at the ACP `session/request_permission` layer (including `skip` mode, merged into a single per-session permission denier alongside `nativeSubagents: false` so predicates never overwrite each other), and logs a one-time visible warning step if agy still attempts it. Bridged `mcp_*` tools and DSH `timeline_*` tools are never blocked.

### 中文

- **新特性(配置,桥接)：新增 `nativeUpdateSteps` 开关，可优先使用 DSH Timeline（`timeline_*`）替代 AGY 原生 `update_steps`（issue #468，感谢 @TZHCODY）。** 默认保持 `true`（提示词字节、工具行为与上游缓存哈希完全不变）。设为 `nativeUpdateSteps: false`（可通过 设置 → 运行时控制 →「AGY 原生 update_steps」、HTTP `/config`、插件配置或 `DSH_AGY_NATIVE_UPDATE_STEPS=false`）后：在非辅助回合注入精简的 `timeline_*` 路由提示；在 ACP `session/request_permission` 层（含 `skip` 模式）拒绝未带 `mcp_` 前缀的原生 `update_steps`，并与 `nativeSubagents: false` 合并为单一 `permissionDenier` 避免互相覆盖；若仍尝试调用则记录一次性可见告警卡片。桥接的 `mcp_*` 工具与 DSH `timeline_*` 工具绝不被拦截。

## 0.6.206 (2026-12-29)

### English

- **Fix(background-wakeup,acp): stop duplicate `[Background Task Wakeup]` notices after a non-released native agy timer already fired and reported (issue #467).** When a parallel non-`schedule` tool prevents `scheduleReleased` from cancelling the ACP turn, agy's native timer stays alive and runs its follow-up wave autonomously. The DSH-side local schedule timer is now explicitly marked as a fallback (`nativeAcp`): instead of firing blindly at `delayMs + 2s` (or staying armed because default `TimerCondition: 'never'` never matches `matchesTimerCondition`), it holds in 2s re-check slices (bounded at 90s past original due time) while native ACP post-turn work or a foreground turn is active, and `clearNativeScheduleFallbacks()` clears due/near-due native fallback timers and drops queued `kind: 'schedule'` notices as soon as a native ACP report is presented, wake-delivered, or confirmed on screen. Future schedules and genuine fallback wakes (when the native timer never fires) are preserved.

### 中文

- **修复(后台唤醒,acp)：非释放的 agy 原生定时器已触发并完成汇报后不再重复推送 `[Background Task Wakeup]`（issue #467）。** 当并行调用的非 `schedule` 工具使 ACP 回合未触发 `scheduleReleased` 时，agy 原生定时器仍存活并会在到点后自主执行后续工具与报告。DSH 本地定时器现在显式标记为兜底角色（`nativeAcp`）：不再在 `delayMs + 2s` 盲目唤醒，也不因默认 `TimerCondition: 'never'` 无法匹配 `matchesTimerCondition` 而残留；原生 ACP 波次或前台回合活动期间按 2s 分片延后（最长不超过原始到点后 90s），并在原生 ACP 报告直呈、经唤醒交付或经 `noteAcpReport` 确认落屏时由 `clearNativeScheduleFallbacks()` 统一清理已到点/临近到点的原生兜底定时器及已排队的 `kind === 'schedule'` 通知。未来到期的定时器与原生静默时的兜底唤醒均完整保留。

## 0.6.205 (2026-12-29)

### English

- **Fix(acp,client): guard `document` teardown on hosts without a DOM and restore `sendSteerablePrompt` execution in `runAcpTurn` when `onSteerReady` is omitted.** Restore the `typeof document !== 'undefined'` guard in `src/client/index.ts` so VM/SSR environments no longer throw `ReferenceError` on teardown, and avoid short-circuiting `sendSteerablePrompt(...)` behind optional chaining.
- **Style(client,i18n): align console theme tokens to DSH `--dsw-alias-*`, remove decorative chrome, raise micro-text floors to `11px`/`12px`, and simplify setting copy across `zh`, `en`, `es`, and `pt-BR`.** Remove decorative blue drop shadows and colored left-edge seat bars, keep passive pills borderless, and rewrite technical descriptions into plain language.
- **Refactor(arch,budgets,hygiene): tighten architecture, size, and error-handling ratchets across the codebase.** Promote 9 shared helpers into `src/runtime/` and `src/provider/` (cutting cross-layer runtime edges from `36` to `14` with `0` cycles and `0` hard violations), decompose all `32` oversized functions (`>120` lines) down to `0` (extracting `src/features/acp/run-prompt.ts`, `src/common/config-layers.ts`, and `src/host/oneshot-attempt.ts`), rename all `4` grab-bag modules (`4 -> 0`), and replace swallowed errors across all `>= 4`-hotspot files (`293 -> 148`, max `3`/file) with explicit error handling.
- **Chore(docs,packaging): move internal Gemini App architecture spec into `.spec/gemini-app-architecture.md` and exclude `CHANGELOG.md` from the published npm tarball.**

### 中文

- **修复(acp,client)：补齐无 `document` 宿主的卸载守卫，并修复 `runAcpTurn` 在未传 `onSteerReady` 时跳过 `sendSteerablePrompt` 的问题。** 恢复 `src/client/index.ts` 中的 `typeof document !== 'undefined'` 判断以避免 VM/SSR 环境下抛出 `ReferenceError`，并消除可选链对 `sendSteerablePrompt(...)` 的短路。
- **样式(client,i18n)：控制台样式变量对齐 DSH `--dsw-alias-*` 主题 token、移除装饰性蓝光与左彩边、最小字号抬升至 `11px`/`12px`，并同步完成 `zh`/`en`/`es`/`pt-BR` 四语言设置文案人话化。**
- **重构(arch,budgets,hygiene)：全面收紧架构分层、体积预算与错误处理棘轮。** 将 9 个共享模块上移至 `src/runtime/` 与 `src/provider/`（运行时跨层依赖 `36 -> 14`，0 循环 / 0 硬违规），拆分全部 `32` 个超过 120 行的函数至 **`0`**（抽出 `src/features/acp/run-prompt.ts`、`src/common/config-layers.ts`、`src/host/oneshot-attempt.ts`），重命名全部 `4` 个杂物文件名（`4 -> 0`），并清理全部 `>= 4` 静默吞错热点文件（`293 -> 148`，单文件最高 `3`）。
- **杂项(docs,packaging)：将内部 Gemini App 架构文档迁至 `.spec/gemini-app-architecture.md`，并将 `CHANGELOG.md` 移出 npm 发布包。**

## 0.6.204 (2026-12-29)

### English

- **Fix(bridge): keep grant-pinned ACP step wait alive across multi-second same-turn `agy_tool` replay gaps (issue #464).** Pin `TurnOwner.valid()` to `assembly.signal` and the session route token across step-release gaps, raise the default host-side ACP grant rebind wait budget to `ACP_GRANT_STEP_WAIT_MS` (`30s`) while keeping `DSH_MCP_STEP_WAIT_MS=0` on the stdio bridge, and slice `waitForToolChange` every `500ms` under the `pending` guard (with a `-20ms` timer jitter tolerance) so turn abort or unbind exits promptly without borrowing later turns.
- **Fix(session-records,translation): support `@deepseek-ai/dsh-session-store` on DSH 0.3+ and show unsaved translations without duplicate model calls (issue #465).** Declare `@deepseek-ai/dsh-session-store` as an optional peer dependency and resolve `appendPluginRecord` from `@deepseek-ai/dsh-session-store` first with fallback to `@deepseek-ai/dsh-session` (preserving issue #188's no-raw-`session.append` guard, also restoring `acp-report` and `acp-notice` persistence on DSH 0.3+). Expose `TranslateResult.persisted` and enter an amber `unsaved` button state with a copyable preview dialog when persistence fails, reopening the cached translation on repeat clicks without re-calling the model.
- **Fix(provider,accounts): harden wildcard `userSourceKinds`, quarantine corrupt `pool.json` after `last-good` recovery, and follow symlinked workspace skill directories.** Prevent `userSourceKinds: ['*']` from promoting `skill-catalog` or explicit DSH synthetic `ContextForm` entries; rename corrupt `pool.json` out of the way after recovering from `.last-good` so subsequent persists succeed; allow symlinked skill folders during native skill deduplication.
- **Chore(lint): tighten `budgets-allowlist.json` and `hygiene-allowlist.json` ratchets to lock prior reductions.**

### 中文

- **修复(bridge)：在同回合多秒 `agy_tool` 回放空窗内保持 grant 钉选的 ACP 步骤等待（issue #464）。** 将 `TurnOwner.valid()` 绑定到 `assembly.signal` 与会话路由 token 以跨越步骤释放空窗，宿主侧 ACP grant 重绑默认等待预算提升至 `ACP_GRANT_STEP_WAIT_MS`（`30s`），同时保留 stdio 桥的 `DSH_MCP_STEP_WAIT_MS=0` 回合隔离不变式，并在 `waitForToolChange` 的 `pending` 守卫下按 `500ms` 分片复核（含 `-20ms` 定时器抖动容差），确保回合中止或解绑立即退出且绝不借用后续回合。
- **修复(session-records,translation)：适配 DSH 0.3+ `@deepseek-ai/dsh-session-store` 并在保存失败时直接展示译文且避免重复调用模型（issue #465）。** 将 `@deepseek-ai/dsh-session-store` 声明为可选 `peerDependencies`，按 `@deepseek-ai/dsh-session-store` → `@deepseek-ai/dsh-session` 顺序解析 `appendPluginRecord`（保留 issue #188 不回退裸 `session.append` 的底线，同时恢复 DSH 0.3+ 上 `acp-report` 与 `acp-notice` 落库）。新增 `TranslateResult.persisted`，落库失败时按钮进入琥珀色 `unsaved` 状态并弹出可复制预览框，再次点击直接重开缓存译文。
- **修复(provider,accounts)：加固通配 `userSourceKinds`、在 `last-good` 恢复后隔离损坏的 `pool.json` 并支持软链接工作区 Skill 目录。** 防止 `userSourceKinds: ['*']` 误升 `skill-catalog` 或显式 DSH 合成 `ContextForm` 条目；从 `.last-good` 恢复后重命名隔离损坏的 `pool.json`，避免后续写入被永久阻断；原生 Skill 去重跟随软链接目录。
- **杂项(lint)：收紧 `budgets-allowlist.json` 与 `hygiene-allowlist.json` 棘轮基线以锁定存量改进。**

## 0.6.203 (2026-12-29)

### English

- **Fix(acp): warn instead of returning stale `end_turn` when async hold is interrupted, and stop 3.5s text-quiet early settlement during autonomous waves (issue #463).** Emit a bilingual synthetic interruption notice and tag `_agyHoldInterrupted` when `bg-hold` breaks due to `proc_exit`, `idle_cap`, `turn_cap`, or `max_continuations` (skipping retries). Add `autonomousTextFallbackMs` (default `30000ms`) so autonomous waves that already emitted text without `usage_update` or terminal `PLANNER_RESPONSE` wait for completion instead of settling after `3.5s`.
- **Fix(credentials,quota): avoid adopting desktop `unified`/foreign-client grants and clearing `cliUsageSkipUntil` on manual sync (issue #459).** Preserve `unified` and `client_id` metadata when reconciling Windows primary credentials so healthy cached primary grants are not overwritten by Antigravity desktop re-logins; skip `authRequired` quarantining when a system-HOME `unified`/foreign-client grant fails REST refresh with `unauthorized_client`/`invalid_client`. Also clear `cliUsageSkipUntil` when `force=true` so manual quota sync can lift `VALIDATION_REQUIRED`.
- **Fix(bridge): surface an actionable preset hint when DSH Auto review rejects synthetic bridge call IDs (issue #462).** Annotate `pending root call is missing or ambiguous in the session log` errors and update `approvalPresetHint` / `docs/CONFIGURATION.md` to guide users toward `/permission workspace-write`.
- **Feat(client): expose `mcpConfigScope` and `mcpUseHostToolPolicy` in settings UI (PR #452, thanks @Ronnoc).** Add localized toggles/controls and end-to-end relay integration coverage.
- **Fix(toolview,bridge): forward bridged `presentationMeta` and delegate plugin `tool.call.toolview` cards (PR #453, thanks @Ronnoc).** Allow third-party DSH plugin tool views to render natively when called through the reverse MCP bridge.
- **Fix(stream): cap retained text accumulators without clipping live deltas or tool JSON (PR #456, thanks @Sheldon-Bacchus; #449).** Bound runaway in-memory text accumulation at 2M chars while keeping streaming deltas and tool call arguments intact.
- **Perf(client): batch DOM observer mutations, bound queue, and rescan on unlock (PR #457, thanks @Sheldon-Bacchus; #449).** Coalesce observer triggers via rAF with a 256-item bounded queue and trigger clean rescans when scroll/interaction locks release.
- **Feat(persist,lock): async debounced persistence, file-lock hardening, and `PoolStore`/`SessionStore` merge fencing (PR #458, thanks @Sheldon-Bacchus; #449).** Reduce synchronous disk I/O contention across concurrent host processes while preserving dirty-key merge invariants.
- **Fix(provider,config): support configurable `userSourceKinds` and `syntheticSourceKinds` (PR #460, thanks @zeshuochen; #454).** Extend #454 channel classification with env/override/entry-config allowlists.
- **Fix(provider): deduplicate AGY-native workspace skills from forwarded DSH `<available_skills>` (PR #461, thanks @Ronnoc).** Prevent duplicate skill injection when skills already exist natively in the workspace.

### 中文

- **修复(acp)：异步等待中断时补发警告而非返回旧 `end_turn`，并修复自主波次 3.5s 文本静默误结算（issue #463）。** 当 `bg-hold` 因 `proc_exit`、`idle_cap`、`turn_cap` 或 `max_continuations` 中断且仍有未完成任务/未回复通知时，标记 `_agyHoldInterrupted`（跳过重试）并输出中英双语中断提示。新增 `autonomousTextFallbackMs`（默认 `30000ms`），防止已输出文本但尚未收到 `usage_update` 或终端 `PLANNER_RESPONSE` 的自主波次被 `3.5s` 静默阈值提前结束并释放 MCP 绑定。
- **修复(credentials,quota)：避免采纳桌面端 `unified`/异源 client 凭据导致误标 `authRequired`，并在手动同步时清除 `cliUsageSkipUntil`（issue #459）。** 解析并保留 `unified` 与 `client_id` 元数据，主凭据健康时不以桌面端写入的异源 grant 覆盖 `.primary-credential.json`；system-HOME 持有 `unified`/异源 client 凭据在 REST 刷新返回 `unauthorized_client`/`invalid_client` 时不再误标 `authRequired`。同时在 `force=true` 手动同步配额时清除 `cliUsageSkipUntil`，以便解除 `VALIDATION_REQUIRED`。
- **修复(bridge)：在 DSH Auto review 拒绝合成桥接 call ID 时给出可操作指引（issue #462）。** 捕获 `pending root call is missing or ambiguous in the session log` 并附加切换到 `/permission workspace-write` 的提示，同时补齐 `approvalPresetHint` 与 `docs/CONFIGURATION.md` 说明。
- **新特性(client)：设置页暴露 `mcpConfigScope` 与 `mcpUseHostToolPolicy`（PR #452，感谢 @Ronnoc）。** 补齐多语言控件与子代理中继端到端测试。
- **修复(toolview,bridge)：透传反向桥 `presentationMeta` 并委托第三方插件 `tool.call.toolview` 卡片（PR #453，感谢 @Ronnoc）。**
- **修复(stream)：为流式文本累加器设置 2M 保留上限，同时不裁剪实时 delta 与完整工具 JSON（PR #456，感谢 @Sheldon-Bacchus；#449）。**
- **性能(client)：DOM 观察器 rAF 合批、256 条有界队列与解锁重扫（PR #457，感谢 @Sheldon-Bacchus；#449）。**
- **新特性(persist,lock)：异步防抖持久化、跨进程文件锁加固与 `PoolStore`/`SessionStore` 合并围栏（PR #458，感谢 @Sheldon-Bacchus；#449）。**
- **修复(provider,config)：支持可配置的 `userSourceKinds` 与 `syntheticSourceKinds`（PR #460，感谢 @zeshuochen；#454）。**
- **修复(provider)：去重 AGY 原生工作区 skills，避免与 DSH `<available_skills>` 重复注入（PR #461，感谢 @Ronnoc）。**

## 0.6.202 (2026-12-27)

### English

- **Fix(provider,host): treat `plugin:<channel>` messages with `form: 'user'` or `'message'` as real human input (issue #454).** External chat-channel plugins no longer get their inbound messages dropped as synthetic `plugin:*` telemetry; notices/snapshots remain synthetic. Human-turn and mid-turn steer recognition share the same rule.

### 中文

- **修复(provider,host)：将 `plugin:<channel>` 且 `form: 'user'` / `'message'` 的消息视为真实用户输入（issue #454）。** 外部聊天通道插件的入站消息不再被 `plugin:*` 合成过滤器丢弃；notice/snapshot 仍按合成上下文处理，human turn 与 mid-turn steer 识别使用同一规则。

## 0.6.201 (2026-12-27)

### English

- **Fix(provider): preserve warm agy conversation bindings across `dsh-live-compact` `spine-checkpoint` / `spine-fold` local pruning (issue #439, PR #444, thanks @chenzemin).** Track `lastSpineKey` watermarks, ignore tool-result spoofing, realign in-memory slicing without mutating the store before turn completion, and rebase stored `lastMessageCount` on confirmed spine advances while keeping full compaction (`keyRotated`) precedence and #273 high-water protection for ordinary shrinks.
- **Fix(sessions, host, acp): guard cross-session `conversationId` collisions with O(1) indexed lookups, split per-step dispatch permits & bare-route turn pinning, harden `staleDispatch()`, and eliminate duplicate `session/cancel` during ACP handoff (issues #425, #434; PRs #445, #446, #447, thanks @Sheldon-Bacchus).** Reject distinct DSH base sessions claiming the same `conversationId` (covering `:acc_*`, `:primary`, `:gemini_api_key`, and `:gemini_key:*` suffixes), replace O(B²) collision scans with a lazy `conversationId` index, pause new dispatches immediately when a step closes while keeping the cross-step run lease alive for in-flight calls, prevent queued calls from an aborted turn from executing on the next turn, and pass `{ skipCancel: true }` into `closeSessionConfirmed()` when handoff already cancelled the holder.
- **Fix(mapper, client): trip runaway streamed URLs and guard oversized compaction mutation scans (PR #448, thanks @Sheldon-Bacchus).** Add an O(N) `StreamUrlCircuitBreaker` / `StreamUrlBreakerPool` capping runaway `search_web` grounding redirect URLs (1024 chars) and ordinary `http(s)` URLs (4096 chars) outside code fences, and skip compaction text-node scans beyond 4096 chars.
- **Fix(client): pass absolute paths in `openInRightSidebar` for DSH `workspaceFiles` (PR #451, thanks @Ronnoc).** Keep absolute paths intact and resolve relative paths against the session working directory when opening local files in DSH's right sidebar.
- **Fix(provider, bridge): recognize `@restregular/dsh-memory` recall snapshots as synthetic context, filter Windows `win_bash` in `host-only` scope, and remove the contradictory host-only routing sentence (issues #441, #442; PR #443).** `{ kind: 'memory', form: 'recall' }` now rides the snapshot channel without triggering false mid-turn `session/cancel` preemption; `win_bash` is excluded in `host-only` scope and host-only routing explicitly allows native AGY workspace file/image/terminal tools.
- **Fix(client): make the `/atw` `BtwCard` header responsive on narrow mobile screens (issue #440).** Allow `.agy-btw-head` and `.agy-btw-actions` to wrap cleanly with right alignment, let `.agy-btw-status` shrink with ellipsis so Collapse and Dismiss buttons are never clipped, and bound the copy-toast timer and retired-epoch cache.
- **Fix(media, test): preserve up to `maxRetained` jobs and enforce strict eviction bounds in `MediaJobStore`, fix cross-platform download-dir assertion on Windows, and add Gemini API media backend/parser/artifact regression coverage.**

### 中文

- **修复(provider)：在 `dsh-live-compact` 的 `spine-checkpoint` / `spine-fold` 局部修剪下保留暖 `agy` 会话绑定（issue #439，PR #444，感谢 @chenzemin）。** 跟踪 `lastSpineKey` 水印、忽略 tool-result 伪造、回合成功前仅在内存重对齐切片位置、确认推进后重设 `lastMessageCount` 基线，同时保持全量压缩（`keyRotated`）优先及普通缩减下的 #273 高水位保护。
- **修复(sessions, host, acp)：为 `SessionStore` 增加跨会话 `conversationId` 冲突防线与 O(1) 索引查询、拆分单步分发许可与裸路由回合钉选、加固 `staleDispatch()` 并消除 ACP 交接重复 `session/cancel`（issue #425、#434；PR #445、#446、#447，感谢 @Sheldon-Bacchus）。** 拒绝不同 DSH 基础会话共享同一 `conversationId`（覆盖 `:acc_*`、`:primary`、`:gemini_api_key` 与 `:gemini_key:*` 后缀），以懒建索引替代 O(B²) 全表扫描；步骤关闭时立即暂停新分发同时保持跨步运行租约让在途调用平滑收尾，阻止已中止回合排队调用落入下一回合，交接已取消时通过 `{ skipCancel: true }` 避免重复取消。
- **修复(mapper, client)：流式超长 URL 熔断与超大文本节点压缩扫描防护（PR #448，感谢 @Sheldon-Bacchus）。** 新增 O(N) `StreamUrlCircuitBreaker` / `StreamUrlBreakerPool`，在代码块外实时截断失控的 `search_web` 跳转链接（1024 字符）与普通超长 `http(s)` 链接（4096 字符），并对超过 4096 字符的文本节点跳过压缩标记扫描。
- **修复(client)：`openInRightSidebar` 传递绝对路径以适配 DSH `workspaceFiles`（PR #451，感谢 @Ronnoc）。** 打开右侧栏预览时保留绝对路径，并将相对路径按会话工作目录解析为绝对路径。
- **修复(provider, bridge)：将 `@restregular/dsh-memory` 的 `{ kind: 'memory', form: 'recall' }` 识别为合成快照上下文、`host-only` 纳入 Windows `win_bash` 过滤并消除自相矛盾的路由提示词（issue #441、#442；PR #443）。** 记忆 recall 经 snapshot 通道传递而不再触发错误 `session/cancel` 抢占；`host-only` 不再暴露 `win_bash` 并明确放行 AGY 原生工作区文件/图片/终端工具。
- **修复(client)：适配手机窄屏下的 `/atw` 旁路提问卡片顶栏布局（issue #440）。** 允许 `.agy-btw-head` 与 `.agy-btw-actions` 自动折行并靠右对齐、状态文本可收缩省略，确保「收起」与关闭按钮永不被裁剪，并收紧复制提示定时器与退役 epoch 集合上限。
- **修复(media, test)：修复 `MediaJobStore` 持久化截断至 30 条及驱逐边界问题、修复 macOS 下载目录测试在 Windows 下的路径分隔符断言，并补齐 Gemini API 媒体后端/解析器/产物校验回归测试覆盖。**

## 0.6.200 (2026-12-25)

### English

- **Perf(client, http): memoize tool-card parsing and rendering, slim DOM observers, add `/session-view` & `/status` ETag `304`, and respect `prefers-reduced-motion`.**
  - **Toolview caching & memoization:** Cache `parseArgs`, `mirrorInfo`, `mirrorCardModel`, `runCodeModel`, and synthetic `run_code` mirror blocks per `ToolBlock` via `WeakMap`, reuse parsed `info` in `buildCardModel`, and wrap registered `agy_tool` and `run_code` toolviews with `React.memo` using `sameToolViewProps` / `sameToolBlock` comparators so streaming ticks skip unchanged cards.
  - **DOM observer slimming:** Update `hasRelevantCompactionMutation` to match exact selectors and inspect legacy escaped text only on leaf `<p>` nodes (`childElementCount === 0`) or small containers (≤3 children) instead of flattening `el.textContent` on large added `<div>`/`<blockquote>` subtrees; scope `installSettingsNavIcon` observer triggers to `[role="dialog"]` / `.dsh-settings-nav` mutations.
  - **HTTP polling ETag `304`:** Send `If-None-Match` in client `/session-view` polling (skipping JSON parsing and re-renders on `304`, interval `1.5s` → `2.5s`); extend `sendJsonWithEtag` with optional `etagBody` and compute `/status` ETags excluding volatile diagnostic fields (`cacheStats`, `lastRun`) while still returning them on `200`.
  - **Reduced-motion support:** Honor `@media (prefers-reduced-motion: reduce)` across `.agy-spinner`, `.agy-live-dot`, `.agy-shimmer-track::after`, `.agy-tsl-spinner`, and image/sidebar media spinners.

### 中文

- **性能(client, http)：缓存工具卡解析与渲染、瘦身 DOM 观察器、补齐 `/session-view` 与 `/status` 的 `ETag / 304` 并尊重 `prefers-reduced-motion`。**
  - **工具卡缓存与 memo：** 对 `parseArgs`、`mirrorInfo`、`mirrorCardModel`、`runCodeModel` 与 `run_code` 合成镜像块按 `ToolBlock` 做 `WeakMap` 缓存并在 `buildCardModel` 中复用已解析的 `info`；为注册的 `agy_tool` 与 `run_code` 视图外包 `React.memo`（`sameToolViewProps` / `sameToolBlock`），流式输出跳过未变化卡片。
  - **DOM 观察器瘦身：** `hasRelevantCompactionMutation` 禁止对大 `<div>`/`<blockquote>` 读取全子树 `el.textContent`，改为先匹配精确选择器并仅对叶子 `<p>` 或 ≤3 子节点的小容器检查旧版转义文本；`installSettingsNavIcon` 仅在 `[role="dialog"]` / `.dsh-settings-nav` 相关变动时触发同步。
  - **轮询 ETag `304`：** 客户端 `/session-view` 轮询携带 `If-None-Match`（命中 `304` 零解析零重渲染，周期由 `1.5s` 调至 `2.5s`）；`sendJsonWithEtag` 新增可选 `etagBody`，`/status` 排除易变诊断字段（`cacheStats`、`lastRun`）计算 ETag，`200` 响应仍完整携带。
  - **减弱动态效果：** 为 `.agy-spinner`、`.agy-live-dot`、`.agy-shimmer-track::after`、`.agy-tsl-spinner` 及图片/侧栏媒体转圈动画补齐 `@media (prefers-reduced-motion: reduce)` 停止规则。

## 0.6.199 (2026-12-25)

### English

- **Fix(host, provider): propagate DSH v0.4 multi-folder workspace directories (PR #437, thanks @handsomexdd1024).** Resolve additional workspace directory resources from `workspaceRegistry.environments` (preferring the latest `environment/change` event, falling back to `resolveBySession` and parent subagent sessions, while preserving worktree isolation) and `runtime-context` (`session-environment:other-directories`), propagating them to CLI `--add-dir`, ACP `additionalDirectories`, and `activeCwds()` (`/media`, `/open`, `/embed`, `/ecosystem`). When `forwardSystemPrompt` is `false`, forward only the concise `Other directories of this session: [...]` line under a hash-watermarked snapshot key.
- **Fix(tools): declare `host: 'independent'` on agy DSH tools for DSH 0.3/0.4 Execution Host sessions (issue #436).** Tag `agy_tool`, `agy_ask`, `agy_image`, `agy_media`, and `agy_research` via `defineHostIndependentTool` so mirrored tool cards and host-side Antigravity/Gemini tools no longer fail with `HOST_UNSUPPORTED` on SSH/WSL execution hosts.
- **Feat(acp): steer the running agy turn natively instead of restarting it (PR #427, thanks @Ronnoc).** On ACP transport, mid-turn `next-step` messages join the live turn via a second `session/prompt` without interrupting running tools, settling only on the newest request and advancing message watermarks; model/account switches, compactions, attachments, slash commands, bridged tool results, or refusal/timeout cleanly fall back to cancel-and-restart.
- **Fix(windows): resolve `agy 1.5.30+` / `1.6.4` unified credential slot and fix probe-home NTFS junction errors (issues #431, #421; PR #432, thanks @denebwang).** Route Windows Credential Manager access across `gemini:antigravity-unified` and `gemini:antigravity` based on `AGY_UNIFIED_LOGIN` and `~/.gemini/antigravity-unified-session` with fail-closed `ERROR_NOT_FOUND` vs I/O-error distinction; switch Windows zero-MCP `probe-home/.gemini/antigravity-cli` to a real directory (losslessly self-healing legacy junctions) so Go `os.MkdirAll` no longer fails with `Cannot create a file when that file already exists`, and sync `.gemini/antigravity-unified-session` into probe homes across platforms.
- **Fix(quota, acp): unblock mid-window quota refills, keep paid idle 3P 5h buckets, and fix async-hold transcript ordering (PR #435, thanks @running-syh).** Remove drained-window monotonic clamping, reconcile cooldowns on authoritative mid-window refills (≥15% jump), forward `cache/default_project_id.txt` in REST quota/reset calls, preserve 100% idle `3p-5h` on paid accounts with a real 5h bucket (while keeping #143 free-tier stripping), respect task/subagent spawn and completion causal boundaries in `AcpAsyncHoldTracker`, and reset/dedupe post-tool synthetic replies in `holdAcpAsyncTurnIfNeeded`.
- **Feat(media): add orthogonal media & deep research capabilities behind experimental opt-in switches.** Add `agy_media` (video/music/TTS) and `agy_research` (Deep Research) with Cost Gate billing protection, per-capability bucket cooldowns, egress×instance concurrency control, and multi-account rotation across Gemini App and Gemini API `v1beta`; gate registration behind default-off Experimental toggles in Settings and Cost-Gate authorized backends.
- **Chore(models, ui, macos, perf): drop retired Argon/GPT-OSS families, fold Orchestrator picker row, harden macOS keychain hygiene, and reduce DOM/ACP overhead.** Remove retired Argon and `openai` (GPT-OSS) families with transparent state migration; fold `gemini-pro-orchestrator*` into one `Orchestrator` row with per-account wire-slug selection; brand active account card borders by pinned family; add macOS boot-id invalidation (`50ms` async check) and hot-toggle quarantine for `macFileAuthOnly`; pre-filter embed and self-injected decision-chip DOM mutations, show running task count in the Orchestration tooltip, and refine multi-wave `BackgroundWaitMonitor` / `TaskActivityTracker` tracking.

### 中文

- **修复(host, provider)：透传 DSH v0.4 多文件夹工作区目录（PR #437，感谢 @handsomexdd1024）。** 从 `workspaceRegistry.environments`（优先最新 `environment/change` 事件，回退 `resolveBySession` 与父子代理会话，同时保持 worktree 隔离）及 `runtime-context`（`session-environment:other-directories`）解析附加工作区目录，自动并入 CLI `--add-dir`、ACP `additionalDirectories` 与 `activeCwds()`（`/media`、`/open`、`/embed`、`/ecosystem`）；在 `forwardSystemPrompt: false` 时仅按独立快照哈希水印透传精简的 `Other directories of this session: [...]` 目录提示。
- **修复(tools)：为 DSH 0.3/0.4 Execution Host 模式声明 `host: 'independent'`（issue #436）。** 通过 `defineHostIndependentTool` 为 `agy_tool`、`agy_ask`、`agy_image`、`agy_media` 与 `agy_research` 标注 `host: 'independent'`，解决 SSH / WSL 非本地执行主机下触发 `HOST_UNSUPPORTED` 的问题。
- **新特性(acp)：支持 ACP 原生轮内插话（steer），不再中断重跑（PR #427，感谢 @Ronnoc）。** ACP 传输下收到 `next-step` 插话时直接发送第二条 `session/prompt` 并入当前回合，不中断运行中工具，仅由最新请求结算回合并推进消息水印；遇到换模型/换号、压缩、附件、斜杠命令、桥接结果或拒收/超时时平滑回退取消重跑。
- **修复(windows)：适配 `agy 1.5.30+` / `1.6.4` 统一凭据槽并修复 probe-home NTFS junction 报错（issue #431、#421；PR #432，感谢 @denebwang）。** 按 `AGY_UNIFIED_LOGIN` 与 `~/.gemini/antigravity-unified-session` 路由 `gemini:antigravity-unified` / `gemini:antigravity` 凭据槽并严格区分 `ERROR_NOT_FOUND` 与 I/O 错误（fail-closed）；Windows 零 MCP 探针目录的 `.gemini/antigravity-cli` 改为真实目录（无损自愈旧版遗留 junction），消除 Go `os.MkdirAll` 的 `Cannot create a file when that file already exists` 错误，并在全平台同步 `.gemini/antigravity-unified-session`。
- **修复(quota, acp)：解除窗口内配额回升下钳、保留付费闲置 3P 5h 桶并修复 async-hold 日志因果序（PR #435，感谢 @running-syh）。** 移除旧版单调下钳并在窗口内权威大幅回升（≥15%）时自动解除过时冷却，REST 配额与重置卡透传 `default_project_id.txt`；付费号存在真实 5h 桶时保留 100% 闲置 `3p-5h`（保留 #143 免费号剔除规则）；`AcpAsyncHoldTracker` 维护任务/子代理启动与完成因果边界，`bg-hold` 工具调用后重置并去重合成回复。
- **新特性(media)：新增正交多模态媒体与深度研究能力（实验性默认关闭）。** 新增 `agy_media`（视频/音乐/TTS）与 `agy_research`（Deep Research），内置 Cost Gate 计费防护、按能力桶冷却、出口×实例并发控制与 Gemini App / Gemini API `v1beta` 多账号轮换，并在设置页「功能 → 实验性功能」提供默认关闭开关与已授权后端门控。
- **优化(models, ui, macos, perf)：移除已下架 Argon/GPT-OSS 族、折叠统一 Orchestrator 行、加固 macOS 钥匙串自愈并优化前端与后台任务追踪。** 透明迁移移除已下架 Argon 与 `openai`（GPT-OSS）族；将 `gemini-pro-orchestrator*` 折叠为单一 `Orchestrator` 选项并按账号自动映射真实 wire slug；活跃账号卡片边框按钉选模型族显示品牌色；macOS 钥匙串缓存新增 `bootId` 重启失效（50ms 异步预检）及 `macFileAuthOnly` 热切换隔离；新增 embed 与决策卡片自注入 DOM 变更预过滤、编排按钮运行中任务数提示及多波次 `BackgroundWaitMonitor` / `TaskActivityTracker` 改进。

## 0.6.198 (2026-12-25)

### English

- **Fix(ptc): detect `tools.<name>:` declarations in newer DSH PTC `tools:sdk` format (PR #428, thanks @Ronnoc).** `sdkDeclaresTool()` now also matches line-anchored `tools.<name>: (` / `tools["<name>"]: (` declarations, so PTC tool detection works on newer DSH builds (including `update_goal`, `exit_plan_mode`, `ask_user_question`, and `agy_tool` mirror detection).
- **Fix(host): strip `callId` from bridged Plan Mode review requests (issue #429, PR #430, thanks @IdLeoO).** Only `agy-mcp-*` `plan-review` intents are cleaned before DSH looks up the plan, so reverse-bridge `exit_plan_mode` no longer shows "无法读取计划 / 未找到这份计划".

### 中文

- **修复(ptc)：识别新版 DSH PTC `tools:sdk` 的 `tools.<name>:` 声明（PR #428，感谢 @Ronnoc）。** `sdkDeclaresTool()` 现在同时匹配行首 `tools.<name>: (` / `tools["<name>"]: (` 声明，避免新 DSH 下 PTC 工具检测失效（影响 `update_goal`、`exit_plan_mode`、`ask_user_question` 与 `agy_tool` 镜像检测）。
- **修复(host)：从桥接 Plan Mode 审核请求中移除 `callId`（issue #429，PR #430，感谢 @IdLeoO）。** 仅清理 `agy-mcp-*` 的 `plan-review` intent，反向桥调用 `exit_plan_mode` 时不再显示“无法读取计划 / 未找到这份计划”。

## 0.6.197 (2026-12-24)

### English

- **Fix(windows, mcp): keep the sanitize shim's exit clean when it reaps an EOF-ignoring child.** On Windows, the shim terminates the child tree with `taskkill`, which reports exit code 1; the child exit handler then propagated that code even though the shutdown was intentional, failing the EOF-termination contract. A child that exits after the shim has begun shutting down now exits 0, while unexpected child exits still propagate their real code.

### 中文

- **修复(Windows / MCP)：清理拒绝 EOF 的子进程时，sanitize 垫片现在保持干净退出。** Windows 上垫片用 `taskkill` 终止子进程树，后者返回退出码 1；子进程 exit 处理器此前会把该码继续传播，尽管这是主动关闭，导致 EOF 终止契约测试失败。现在只要垫片已进入 shutdown，子进程退出即返回 0；非预期退出仍保留真实退出码。

## 0.6.196 (2026-12-23)

### English

- **Fix(gemini-app): switch the macOS Gemini.app window to Task mode and auto-approve its folder-access card before dispatching the handoff prompt.** A fresh macOS chat opens in Chat mode, where the model never reads `.gemini-handoff/prompt-<jobId>.md` or writes `progress-<jobId>.jsonl`; `watchHandoffJob` then idled for `taskIdleTimeoutMs` (default 300000 ms) and failed the turn with `handoff job … timed out after 300000ms of inactivity`. `buildMacOsDispatchJxa` now presses the composer's Task toggle by its stable `AXIdentifier` (`chat-input-mode-assign`, the unlabeled toggle has no readable AX title/help), verifies `AXSelected` flipped, and raises a clear `UI_SELECTOR_DRIFT` error instead of silently sending in Chat mode. Task mode also asks "Allow Gemini to view and control … folder" in an in-app permission card whose buttons only expose `AXIdentifier` `tab_stop_允许` / `tab_stop_Allow`; while the local watcher runs, `observeTaskEvents` now polls `approvePendingPrompt` (new optional driver hook, implemented by `MacOsGeminiDriver` via `buildMacOsApprovePendingJxa`) and presses that confirm button so the task continues (parity with Windows' `TryApprovePendingAuth`). Added regression tests; opt out with `preferTaskMode: false`.

### 中文

- **修复(gemini-app)：macOS 派发前先切换到 Gemini.app 的任务（Task）模式，并自动允许其文件夹访问授权卡片。** macOS 新对话默认处于 Chat 模式，模型不会读取 `.gemini-handoff/prompt-<jobId>.md`，也不会写 `progress-<jobId>.jsonl`，导致 `watchHandoffJob` 空等 `taskIdleTimeoutMs`（默认 300000 ms）后以 `handoff job … timed out after 300000ms of inactivity` 失败。`buildMacOsDispatchJxa` 现在按稳定的 `AXIdentifier`（`chat-input-mode-assign`，该控件没有可读的 AX 标题/帮助文本）点击输入框的任务切换按钮，确认 `AXSelected` 已切换；若仍停留在 Chat 模式则抛出明确的 `UI_SELECTOR_DRIFT` 错误，而不是静默按 Chat 模式发送。任务模式还会弹出「是否允许 Gemini 查看和控制…文件夹」的应用内授权卡片，其按钮只暴露 `AXIdentifier` `tab_stop_允许` / `tab_stop_Allow`；本地 watcher 运行期间，`observeTaskEvents` 现在轮询 `approvePendingPrompt`（新增的可选 driver 钩子，`MacOsGeminiDriver` 通过 `buildMacOsApprovePendingJxa` 实现）并点击该确认按钮，让任务继续（与 Windows 的 `TryApprovePendingAuth` 对齐）。已补充回归测试；可用 `preferTaskMode: false` 关闭。

## 0.6.195 (2026-12-23)

### English

- **Fix(accounts): default `lowQuotaCooldown` to `false` so accounts rotate on real 429s instead of proactively cooling at 5h ≤ 10% or weekly ≤ 5%.** Updated `defaultConfig().lowQuotaCooldown` to `false`, aligned client UI, `buildSessionView()`, `resolveConsoleHealth()`, and `model-resolution.ts` fallbacks from `!== false` to `=== true` so omitted status fields never flash cooling/amber badges, and synced all 4 locales, `docs/CONFIGURATION.md`, and `.spec/` documentation. Family- and model-level real 429 cooldowns remain active; users who prefer early rotation can still opt in via Settings or `DSH_AGY_LOW_QUOTA_COOLDOWN=1`.

### 中文

- **修复(accounts)：`lowQuotaCooldown`（低额度自动预冷却）默认改为关闭（`false`），持续使用至上游返回真实 429 再切号。** 默认不再在 5 小时额度 ≤ 10% 或周额度 ≤ 5% 时提前冷却；同步将前端 UI、`buildSessionView()`、`resolveConsoleHealth()` 与 `model-resolution.ts` 的缺省语义从 `!== false` 统一为 `=== true`（避免字段缺省时闪现「冷却中」或琥珀色状态），并更新四语言文案、`docs/CONFIGURATION.md` 与 `.spec/` 规格文档。真实族级 / 模型级 429 冷却不受影响，需要提前轮换的用户仍可在设置中开启或设置 `DSH_AGY_LOW_QUOTA_COOLDOWN=1`。

## 0.6.194 (2026-12-22)

### English

- **Perf(host): eliminate synchronous host boot stalls.** Split `undici` into a lazy-loaded `dist/undici-runtime.cjs` chunk via `src/host/undici-runtime.ts` and `src/host/net.ts` (shrinking `dist/index.js` from 1.83 MB to 1.32 MB with zero `UND_ERR_` code and cutting fresh `import()` from ~1.3s to ~57 ms while preserving per-account `accountScope@@effective` connection-pool isolation). Moved macOS `security` keychain repair/purge/provisioning off `runBootHygiene()` into async `runMacKeychainHygieneAsync()` (`src/runtime/agy/keychain-async.ts`) with an mtime/size verification cache (8-account `runBootHygiene()` down from ~1.4s to ~2.6 ms), deduplicated the boot `readAccountCredential()` loop, added `warmSystemProxyAsync()` / `detectSystemProxyNonBlocking()` so `scutil`/`reg`/`gsettings` never block boot or `/status`, and short-circuited `resolveAgyBin()` on the first non-shim executable hit before scanning NVM directories (~38 ms to ~1.2 ms).
- **Perf(probes & processes): zero-MCP probe homes, orphan-free shim shutdown, and lightweight Node runtime.** Added `prepareZeroMcpProbeEnv()` (`src/runtime/agy/probe-home.ts`) redirecting `HOME`/`USERPROFILE`/`GEMINI_CLI_HOME`/`ANTIGRAVITY_GEMINI_DIR` to a reusable zero-MCP probe home (empty `mcp_config.json`/`hooks.json`, linked `.gemini/antigravity-cli` and macOS `Library`) across `usage`, `/credits`, `models`, `acp` tier probes, and warmup probes so probes no longer fork all user MCP servers and Electron shims (`agy usage` spawns 0 MCP children). Updated `mcp-sanitize-shim.ts` to spawn POSIX children in their own process group and escalate `SIGTERM` → `SIGKILL` (Windows `taskkill /T /F`) after `DSH_MCP_SANITIZE_EOF_GRACE_MS` (default 1000 ms) on stdin EOF/`SIGINT`/`SIGTERM`, eliminating orphan leaks. Added `resolveLightweightNodeRuntime()` (`src/runtime/agy/node-bin.ts`) to prefer system `node >= 18` over full Electron binaries for MCP bridge/doctor/hooks. Also shared non-credential caches (`uv`/`pip`/`npm`/`playwright`/`huggingface`/`XDG_CACHE_HOME`) outside isolated account homes in `isolatedHomeEnv()` and added deferred cleanup of expired `context-transfer/`, `crashes/`, and `diagnostics/`.
- **Perf(runtime & client): stop boot storms, minify `dist/client.js`, and speed up `/status`, ecosystem sync, and DOM observers.** Passed `isBoot` from `createQuotaPoller` and added `isAccountQuotaFreshForBoot()` in `sweepPoolQuotas()` so the 5s boot sweep skips snapshots fresher than `0.8 * quotaPollIntervalMs` with no elapsed reset boundary; raised default `modelsCacheTtlMs` to 6 hours and `BOOT_PROBE_DELAY_MS` to 1.5s. Enabled `minify: true` on `dist/client.js` (1.03 MB → 657 kB / 193 kB gzip). Optimized `GET /plugins/agy-link/status` with mtime/size-cached Gemini key lookups, single `geminiApp.publicStatus()`, `WeakMap`-memoized `sanitizeCatalogEntries()`, and single `statSync` in `SessionStore` (~10 ms → <0.2 ms in steady state). Extracted `src/features/ecosystem/snapshot.ts` so `syncEcosystemToPool` / `syncEcosystemToPoolAsync` scan and parse primary HOME once per pass. Added targeted `MutationObserver` filters to `compaction`, `mermaid`, `reasoning`, and image mutation handling, and switched `agy-tv-sweep` shimmer to GPU-composited `transform` with `prefers-reduced-motion` support.

### 中文

- **性能(host)：消除宿主启动同步卡顿。** 通过 `src/host/undici-runtime.ts` 与 `src/host/net.ts` 将 `undici` 拆至懒加载 `dist/undici-runtime.cjs`（`dist/index.js` 从 1.83 MB 降至 1.32 MB、`UND_ERR_` 归零，新进程 `import()` 从 ~1.3s 降至 ~57 ms，保留按账号 `accountScope@@effective` 连接池隔离）。将 macOS `security` 钥匙串修复/清理/创建移出 `runBootHygiene()`，改为带 `mtimeMs + size` 验证缓存的异步 `runMacKeychainHygieneAsync()`（`src/runtime/agy/keychain-async.ts`，8 隔离账号 `runBootHygiene()` 从 ~1.4s 降至 ~2.6 ms），移除启动期重复 `readAccountCredential()` 循环；新增 `warmSystemProxyAsync()` 与 `detectSystemProxyNonBlocking()` 避免 `scutil`/`reg`/`gsettings` 阻塞启动与 `/status`；`resolveAgyBin()` 命中首个非 shim 可执行文件即短路返回，不再无条件扫描 NVM 目录（~38 ms 降至 ~1.2 ms）。
- **性能(探针与进程)：零 MCP 探针目录、MCP shim 孤儿收敛与轻量 Node 运行时。** 新增 `prepareZeroMcpProbeEnv()`（`src/runtime/agy/probe-home.ts`），将 `usage`、`/credits`、`models`、`acp` 档位探针与预热探针的 `HOME`/`USERPROFILE`/`GEMINI_CLI_HOME`/`ANTIGRAVITY_GEMINI_DIR` 指向可复用零 MCP 目录（空 `mcp_config.json`/`hooks.json`，符号链接真实 `.gemini/antigravity-cli` 与 macOS `Library`），避免每次探针拉起全部用户 MCP 与 Electron shim（实测 `agy usage` 为 0 MCP 子进程）。`mcp-sanitize-shim.ts` 在 POSIX 以独立进程组启动子进程，并在 stdin EOF / `SIGINT` / `SIGTERM` 宽限期（`DSH_MCP_SANITIZE_EOF_GRACE_MS`，默认 `1000ms`）后按 `SIGTERM` → `SIGKILL`（Windows 走 `taskkill /T /F`）回收，消除孤儿进程泄漏。新增 `resolveLightweightNodeRuntime()`（`src/runtime/agy/node-bin.ts`），在 Electron 宿主下优先复用系统 `node >= 18`。同时在 `isolatedHomeEnv()` 中共享非凭据缓存（`uv`/`pip`/`npm`/`playwright`/`huggingface`/`XDG_CACHE_HOME`），并在延迟维护中加入过期 `context-transfer/`、`crashes/` 与 `diagnostics/` 清理。
- **性能(运行时与前端)：抑制启动风暴、压缩 `dist/client.js`，加速 `/status`、生态同步与 DOM 监听。** `createQuotaPoller` 传递 `isBoot` 并在 `sweepPoolQuotas()` 中通过 `isAccountQuotaFreshForBoot()` 跳过 `0.8 * quotaPollIntervalMs` 内仍新鲜且无过期重置边界的账号；默认 `modelsCacheTtlMs` 提至 6 小时，`BOOT_PROBE_DELAY_MS` 设为 `1.5s`。为 `dist/client.js` 开启 `minify: true`（1.03 MB → 657 kB / 193 kB gzip）。优化 `GET /plugins/agy-link/status`（Gemini 密钥 mtime/size 缓存、合并 `geminiApp.publicStatus()`、`WeakMap` 缓存 `sanitizeCatalogEntries()`、`SessionStore` 单 `statSync`，稳态 ~10 ms → <0.2 ms）。新增 `src/features/ecosystem/snapshot.ts` 让生态同步每轮仅扫描并解析一次主 HOME。为 `compaction`、`mermaid`、`reasoning` 与图片监听增加精确 `MutationObserver` 过滤，并将 `agy-tv-sweep` 扫光动画改为 GPU 合成 `transform`（支持 `prefers-reduced-motion`）。

## 0.6.193 (2026-12-22)

### English

- **Fix(client): default `showDecisionChips` off (opt-in) and avoid startup flash.** Because DSH's native `ask_user_question` popup (`askQuestionBridge`) already handles real `agy` questions, injecting Markdown decision chips and `[1][2][3]` ask-lists by default cluttered replies and overlapped native popups. `showDecisionChips` now defaults to `false`, the Settings toggle reflects `status.showDecisionChips === true`, and `mountDecisionChips()` requires an explicit `true` from `/status` so startup and older hosts never flash injected cards.
- **Fix(client): stop treating `[P0]`/`[P1]`/`[P2]` defect/report lists as interactive ask-lists.** `parseBracketLists()` now rejects duplicate option keys, items containing `<pre>`/`<table>`/`<blockquote>`, explanatory lead-in paragraphs (sharing `EXPLANATORY_LEAD_IN_RE` with legacy decision chips), priority/severity tags (`[P0]–[P9]`, `[S0]–[S9]`) without an explicit question prompt, and non-numeric nested outlines without an explicit question prompt.
- **Fix(client): align ask-list / question card styles with DSH theme tokens and hide redundant buttons on answered cards.** Replaced hardcoded `#10b981` borders, left accent stripes, and nonexistent `--dsw-alias-bg-l1/l2/hover` variables with DSH's semantic tokens (`--dsw-alias-bg-layer-1/2`, `--dsw-alias-interactive-bg-hover`, `--dsw-alias-state-business-primary`, `--dsw-alias-border-l2/l3`), kept option text selectable, and hid submit/insert buttons in `QuestionCardBody` when `model.output` already contains a settled answer (`A<n>: ...` or JSON `answers`).

### 中文

- **修复(client)：`showDecisionChips` 默认改为关闭（opt-in），并避免启动期闪屏。** DSH 原生 `ask_user_question` 弹窗（`askQuestionBridge`）已接管真实的 `agy` 提问，默认注入 Markdown 决策卡片与 `[1][2][3]` 括号选项条容易造成视觉冗余与误判。现在 `showDecisionChips` 默认 `false`，设置开关以 `status.showDecisionChips === true` 为准，`mountDecisionChips()` 仅在 `/status` 显式返回 `true` 时挂载，避免启动期与旧宿主闪现注入卡片。
- **修复(client)：不再把 `[P0]`/`[P1]`/`[P2]` 等缺陷/报告列表误判为交互式选项题。** `parseBracketLists()` 现在拒绝重复键、包含 `<pre>`/`<table>`/`<blockquote>` 的条目、说明性/分类引出语后的列表（复用 `EXPLANATORY_LEAD_IN_RE`），以及无明确提问语境时的优先级/严重度标签（`[P0]–[P9]`、`[S0]–[S9]`）和带嵌套子列表的非纯数字大纲。
- **修复(client)：统一选项条与提问卡片视觉到 DSH 语义主题变量，并在已作答卡片上隐藏多余按钮。** 移除硬编码 `#10b981` 边框、左侧竖条及不存在的 `--dsw-alias-bg-l1/l2/hover` 变量，改用 `--dsw-alias-bg-layer-1/2`、`--dsw-alias-interactive-bg-hover`、`--dsw-alias-state-business-primary` 与 `--dsw-alias-border-l2/l3`，恢复选项内文字可选中；`QuestionCardBody` 在 `model.output` 已包含确定答案（`A<n>: ...` 或 JSON `answers`）时不再重复显示提交/填入按钮。

## 0.6.192 (2026-12-22)

### English

- **Feat(bridge): let agy handle web search and fetch natively (issue #418, PR #419 thanks @WhiteSailLabs).** Adds the `mcpNativeWeb` / `DSH_AGY_MCP_NATIVE_WEB` switch (default off). When enabled, the reverse bridge removes DSH `web_search` and `web_fetch` before tool projection, dispatch and prompt routing, even when they are allowlisted, so agy can use its native web tools; other DSH tools remain bridged, and the live policy notifies connected clients on toggle changes.

### 中文

- **新特性(bridge)：让 agy 原生处理联网搜索与网页抓取（issue #418，PR #419，感谢 @WhiteSailLabs）。** 新增 `mcpNativeWeb` / `DSH_AGY_MCP_NATIVE_WEB` 开关（默认关闭）。开启后，反向桥在工具投影、分发与提示路由前移除 DSH 的 `web_search` 和 `web_fetch`，即使被允许列表放行，agy 也会使用原生网页工具；其它 DSH 工具仍照常桥接，切换时会通知已连接客户端。

## 0.6.191 (2026-12-22)

### English

- **Feat(policy): enforce the MITNC-1.0 Anthropic/Claude opt-out in code and in the repo shield (ref v2ex.com/t/1266216).** The repository now ships the full shield set — `CLAUDE.md`, `.claude/settings.json` (denies Read/Edit/Bash/WebFetch/Glob/Grep and `exit 2`s every `UserPromptSubmit`/`PreToolUse` hook), `.claudeignore`, `robots.txt` (ClaudeBot / Claude-SearchBot / Claude-User / Claude-Web / anthropic-ai), `.well-known/tdmrep.json` (`tdm-reservation: 1`), and a `no-claude/guard@v1` CI job that fails PRs carrying Claude attribution or missing shield files. The plugin itself now enforces the policy at runtime: `src/host/mcp-anthropic-guard.ts` answers Anthropic/Claude user agents (and `Signature-Agent` values) with `451 Unavailable For Legal Reasons` + `TDM-Reservation: 1` + `X-Robots-Tag: noai` **before** bearer auth on the loopback MCP bridge and before the auth/origin guards on `/plugins/agy-link/*`. Non-Anthropic clients (`agy`, DSH's own UI, curl, node) are untouched; Anthropic IP ranges are deliberately not blocked (shared GCP space). See `docs/NO-ANTHROPIC.md`.
- **Fix(warmup): prune the durable history with the recording clock (issue #418).** `WarmupHistoryStore.save()` pruned with `Date.now()`, so a schedule anchor recorded at a synthetic/past timestamp vanished once real time moved 30 days past it and the daily warmup silently re-fired. `record()` now passes its own clock through to pruning.

### 中文

- **特性(policy)：把 MITNC-1.0 的 Anthropic / Claude 排除条款落到代码与仓库盾上（参考 v2ex.com/t/1266216）。** 仓库现在带齐整套盾：`CLAUDE.md`、`.claude/settings.json`（拒绝 Read/Edit/Bash/WebFetch/Glob/Grep，并在 `UserPromptSubmit` 与每个 `PreToolUse` 直接 `exit 2`）、`.claudeignore`、`robots.txt`（ClaudeBot / Claude-SearchBot / Claude-User / Claude-Web / anthropic-ai）、`.well-known/tdmrep.json`（`tdm-reservation: 1`），以及 `no-claude/guard@v1` CI 任务（PR 带 Claude 署名或缺盾文件即失败）。插件本身也在运行时执行该政策：`src/host/mcp-anthropic-guard.ts` 对 Anthropic/Claude 的 User-Agent（及 `Signature-Agent`）返回 `451 Unavailable For Legal Reasons` + `TDM-Reservation: 1` + `X-Robots-Tag: noai`，且发生在 loopback MCP 桥的 Bearer 鉴权之前、`/plugins/agy-link/*` 的鉴权/同源守卫之前。非 Anthropic 客户端（`agy`、DSH 自身 UI、curl、node）完全不受影响；**不封锁** Anthropic 的 IP 段（共享 GCP 段会误伤正常流量）。详见 `docs/NO-ANTHROPIC.md`。
- **修复(warmup)：持久历史按记录时钟裁剪（issue #418）。** `WarmupHistoryStore.save()` 之前用 `Date.now()` 裁剪，导致以合成/过去时间戳写入的调度锚点一旦被真实时间超过 30 天就被删掉，每日预热会静默重复触发。`record()` 现在把自己的时钟传给裁剪逻辑。

## 0.6.190 (2026-12-21)

### English

- **Fix(client): stop treating explanatory lists and non-final sections as Markdown decision quick-fill chips (issue #414, PR #416 thanks @sergiobuilds).** Legacy decision-chip detection now requires explicit decision phrasing/prompt punctuation, skips explanatory lead-in paragraphs and declarative prose, stops sibling scanning at `<hr>`/headings/non-prompt paragraphs, and attaches cards only to the final decision block while tearing down stale earlier cards during streaming.

### 中文

- **修复(client)：避免把解释性列表和非最终段落误判为 Markdown 决策快速填入卡片（issue #414，PR #416，感谢 @sergiobuilds）。** 旧版决策芯片检测现在要求明确的决策措辞/提示标点，跳过解释性引导段与陈述式散文，遇到 `<hr>`/标题/非提示段落即停止扫描，仅在最终决策块注入卡片，并在流式阶段清理更早的过期卡片。

## 0.6.189 (2026-12-21)

### English

- **Fix(acp): arm one-shot `schedule` release when agy keeps the call `in_progress` (PR #415, thanks @GUODnuli).** agy 1.6.x can keep a one-shot `schedule(DurationSeconds)` tool call in `in_progress` until the timer expires and emit a background-task handoff update with a display title. The turn previously stayed stuck because the handoff text was treated as generic background work, the schedule only completed on `status === completed`, and renamed updates lost the tracked `toolCallId`. Schedule updates are now tracked by id regardless of title, a started non-pending one-shot schedule is armed on handoff text or when the model resumes streaming, and the handoff regex is skipped only for those tracked one-shot schedules. Cron, daemon, subagent and backgrounded-command work still blocks early release, and failed/pending schedules are not armed.

### 中文

- **修复(ACP)：agy 将一次性 `schedule` 保持为 `in_progress` 时仍能正确武装延迟释放（PR #415，感谢 @GUODnuli）。** agy 1.6.x 可能让一次性 `schedule(DurationSeconds)` 工具调用在计时器到期前一直保持 `in_progress`，并发出带显示标题的后台任务交接更新。此前交接文本被当作普通后台工作、schedule 仅在 `status === completed` 时完成、改名更新又丢失已跟踪的 `toolCallId`，导致回合卡住。现在 schedule 更新按 id 跟踪而不依赖标题；已开始且非 pending 的一次性 schedule 在交接文本或模型恢复流式输出时即视为已武装；仅对这类已跟踪的一次性 schedule 跳过交接正则。Cron、daemon、子代理和后台命令仍会阻止提前释放，失败或 pending 的 schedule 不会被武装。

## 0.6.188 (2026-12-21)

### English

- **Fix(acp): fail closed when an empty `session/load` cannot confirm closing the unrestored session (issue #412, thanks @Sheldon-Bacchus).** `restoreAcpSession()` previously caught a non-auth `closeSession()` error in the surrounding load handler and returned `null`, making an unconfirmed close indistinguishable from a failed load. A dedicated `closingUnrestoredSession` flag now rethrows that error so callers do not create a replacement while the previous session may still be alive.
- **Fix(test): normalize the Windows temp-root casing in the transfer-root suite (issue #413).** The test now derives `home` from `realpathSync(mkdtempSync(...))`, so junction targets and `stateDir()` comparisons use the filesystem's canonical casing on machines where `tmpdir()` reports `Temp` and `realpath` reports `temp`.

### 中文

- **修复(ACP)：空 `session/load` 无法确认关闭未恢复会话时失败关闭（issue #412，感谢 @Sheldon-Bacchus）。** `restoreAcpSession()` 此前会把非鉴权的 `closeSession()` 错误交给外层 load 处理器捕获并返回 `null`，使“关闭未确认”与“load 失败”无法区分。现在用独立的 `closingUnrestoredSession` 标记重新抛出该错误，避免旧会话可能仍存活时创建替代会话。
- **修复(测试)：统一 transfer-root 套件在 Windows 上的临时根目录大小写（issue #413）。** 测试现在通过 `realpathSync(mkdtempSync(...))` 得到 `home`，使 junction 目标与 `stateDir()` 比较使用文件系统的规范大小写，覆盖 `tmpdir()` 返回 `Temp` 而 `realpath` 返回 `temp` 的机器。

## 0.6.187 (2026-12-21)

### English

- **Perf(provider): skip the synchronous conversations-directory snapshot when `createAttemptRecorder()` already knows the conversation id (issue #410).** A known initial binding id (ACP reuse / CLI `--resume`) no longer scans the conversations directory on every attempt; omitted/empty ids keep the snapshot-based discovery fallback, and authoritative `init`/`result` conversation ids still override the initial id.
- **Fix(acp): fall back to the detected system proxy when the ACP spawn env has none (issue #409).** GUI-launched hosts often lack shell proxy variables. `applySystemProxyFallback()` injects the detected proxy only when no `HTTP(S)_PROXY`/`ALL_PROXY` variant is set, appends loopback hosts to `NO_PROXY`, folds Windows casing, logs a detection failure at most once, and otherwise preserves the inherited environment.
- **Fix(agy-db): stop the 500ms negative cache from eating WAL-lagged tool args and thoughts (issue #408).** `readFullToolArgs()` / `readStepThoughts()` accept `forceRefresh` (bypasses only the negative cache; positive hits still return immediately), and the new `StepFieldRetry` coalesces concurrent reads per `(conversation, step, field)`, waits 40-120ms, and retries with `forceRefresh`, budgeted per phase (ACTIVE 1-2, DONE 3-4, final 8 attempts).
- **Fix(credentials): adopt a same-email consumer desktop re-login into the primary cache on Windows (issue #407).** With `respectExternalSignIn: true`, `resolvePrimaryCredentialAt()` now reconciles a fresher same-email consumer grant from the credential slot (explicit `consumer`/`oauth-personal` auth method, refresh token present, exact lowercased email match, never non-consumer/GCP), writes the primary cache, updates the last-installed fingerprint and clears a stale `authRequired`.
- **Fix(mcp): make an unbound `/tools` inspectable (issue #403).** The agy-facing answer keeps `tools: []` + `reason: "no-step-binding"` and adds a read-only `diagnostic` (`session`, `scope`, `allowlist`, `registry: { count, tools }`) projected from the live registry without executing tools, minting routes or taking leases; the payload is capped at 256 KiB (drops `inputSchema`, then entries, and flags `truncated`).
- **Feat(client): `showDecisionChips` opt-out toggle (issue #404).** New `DSH_AGY_SHOW_DECISION_CHIPS` setting under Settings → Antigravity. When false, `installDecisionChips()` is never mounted (no MutationObserver/scroll scanning/DOM injection), already-injected `.agy-decision-container`/`.agy-asklist-bar` cards are removed live, and native `ask_user_question` cards are untouched.
- **Also**: `AgyAdapter` delegates Gemini-family turns to the Gemini App channel while `GeminiAppConfig.active` owns the route, the console model catalog now shares the real Gemini App lineup (`hydrogen`/`neon`/`carbon`), and the macOS driver uses the native Accessibility bridge.

### 中文

- **性能(provider)：`createAttemptRecorder()` 已知会话 id 时跳过同步 conversations 目录扫描（issue #410）。** ACP 复用或 CLI `--resume` 已提供初始会话 id 时不再每轮扫描目录；省略/空 id 仍保留基于快照的新库发现回退，事件流中的 `init`/`result` 权威会话 id 仍可覆盖初始值。
- **修复(acp)：ACP 子进程 env 无代理变量时回退到系统检测代理（issue #409）。** GUI 启动的宿主常常没有 shell 代理变量。`applySystemProxyFallback()` 仅在没有任何 `HTTP(S)_PROXY` / `ALL_PROXY` 变体时注入检测到的代理，追加环回地址到 `NO_PROXY`，Windows 下折叠大小写，检测失败最多记录一次，否则原样保留继承环境，避免把本地 MCP/媒体环回流量也送进外部代理。
- **修复(agy-db)：500ms 负缓存不再吃掉 WAL 尚未落盘的工具参数与思考文本（issue #408）。** `readFullToolArgs()` / `readStepThoughts()` 新增 `forceRefresh`（只绕过负缓存，正命中仍直接返回）；新增 `StepFieldRetry` 按 `(conversation, step, field)` 合并并发读取，等待 40–120ms 后带 `forceRefresh` 重试，并按 phase 限定预算（ACTIVE 1–2、DONE 3–4、final 8 次）。
- **修复(credentials)：Windows 下自动采纳同邮箱消费者桌面重登到主账号缓存（issue #407）。** `respectExternalSignIn: true` 时，`resolvePrimaryCredentialAt()` 在返回陈旧缓存前检查凭据槽：仅当 grant 更新、双方都不是非消费者/GCP、`refresh_token` 非空、`auth_method` 显式为 `consumer`/`oauth-personal`、且槽内邮箱与主账号完全一致（小写）时才采纳，随后写回主缓存、更新 last-installed 指纹并清除残留 `authRequired`。
- **修复(mcp)：未绑定路由的 `/tools` 可被只读诊断（issue #403）。** 对 agy 的响应保持 `tools: []` + `reason: "no-step-binding"`，新增只读 `diagnostic`（`session`、`scope`、`allowlist`、`registry: { count, tools }`），直接投影运行时注册表，不执行工具、不创建路由/租约；payload 上限 256 KiB（先丢 `inputSchema`，再截断条目并置 `truncated`）。
- **特性(client)：`showDecisionChips` 隐藏开关（issue #404）。** 设置 → Antigravity 新增开关（环境变量 `DSH_AGY_SHOW_DECISION_CHIPS`）。关闭后不再挂载 `installDecisionChips()`（无 MutationObserver / 滚动扫描 / DOM 注入），并即时移除已注入的 `.agy-decision-container` / `.agy-asklist-bar`；原生 `ask_user_question` 卡片不受影响。
- **另**：`GeminiAppConfig.active` 归属 Gemini 家族时，`AgyAdapter` 把对话委托给 Gemini App 通道；控制台模型目录复用真实桌面模型（`hydrogen`/`neon`/`carbon`）；macOS 驱动使用原生辅助功能桥。

## 0.6.186 (2026-12-21)

### English

- **Perf(provider): skip the synchronous conversations-directory snapshot when `createAttemptRecorder()` already knows the conversation id (issue #410).** With a known initial binding id (ACP reuse or CLI resume), `snapshotConversations()` is no longer called on every attempt; omitted/empty ids retain the snapshot-based discovery fallback, and authoritative `init`/`result` conversation ids still override the initial id.

### 中文

- **性能(provider)：`createAttemptRecorder()` 已知会话 id 时跳过同步 conversations 目录扫描（issue #410）。** ACP 复用或 CLI resume 已提供初始会话 id 时不再每轮调用 `snapshotConversations()`；省略/空 id 仍保留基于快照的新库发现回退，事件流中的 `init`/`result` 权威会话 id 仍可覆盖初始值。

## 0.6.185 (2026-12-20)

### English

- **Fix(acp): retry mid-turn `INVALID_ARGUMENT (code 400)` banners after real output and surface an error if retries are exhausted (issue #402).** The banner is now recognized as an agy failure banner but remains non-transient for zero-output/immediate request or schema failures, so those still fail without retry. Only the ACP mid-turn recovery path treats a 400 banner after `sawRealOutput` as transient (same bounded 2-retry loop as the other upstream banners), preventing silent completed empty turns.

### 中文

- **修复(acp)：`INVALID_ARGUMENT (code 400)` 在已有真实输出后按 mid-turn 上游瞬态错误重试，重试耗尽则显式报错（issue #402）。** 该横幅现在会被识别为 agy 失败横幅，但对零输出/即时的请求或 schema 错误仍保持非瞬态、不重试；只有 ACP mid-turn 恢复路径会在 `sawRealOutput` 为真时将其按瞬态处理（沿用其它上游横幅的有界 2 次重试），避免静默结束为空 completed 回合。

## 0.6.184 (2026-12-20)

### English

- **Fix(bridge): resolve dynamically loaded MCP tools by their original DSH name when AGY calls the pre-compression name (issue #399).** The stdio bridge now falls back from the advertised `name` to `_dshName` when resolving `tools/call`, so `load_tools` catalogs that still return the original long names (e.g. Notion `notion-create-file-upload`) work after dynamic loading while the 64-character advertised alias remains in place. Unloaded/revoked tools are still rejected by the host's step/scope/allowlist checks.

### 中文

- **修复(bridge)：当 AGY 使用压缩前名称调用动态加载的 MCP 工具时，按原始 DSH 名称解析（issue #399）。** stdio bridge 的 `tools/call` 解析现在从对外公布的 `name` 回退匹配 `_dshName`，因此 `load_tools` 返回原始长名称（如 Notion `notion-create-file-upload`）时可在动态加载后正常调用，同时仍保持 64 字符的对外别名；未加载/已撤销工具仍会经过宿主 step/scope/allowlist 准入检查并被拒绝。

<<<<<<< HEAD
## 0.6.183 (2026-12-20)

### English

- **Fix(client,mapper): unify all multimedia and local file previews into the DSH native right sidebar and align icons, context menus, and file-location actions with DSH native UI.**
  - Fix `splitPendingMarkdownLink()` buffering across streamed chunks (including trailing `]` / inline `[` / `![`, `<file://...>`, and `file://localhost/...`) so adjacent local file/image links no longer bypass `normalizeFileLinks()` or render with external globe icons.
  - Add `src/client/images/native-bridge.ts` to bridge DSH native `sessions`, `contextMenus`, `desktopFiles.open`, and 16x16 native file-type icons; route all local image/video/audio/file/toolview/embed clicks into DSH's right sidebar via `openMediaInSidebarOrFallback()` (falling back to lightbox/inline audio only when the sidebar is absent).
  - Remove redundant inline `[预览]`/`[播放]`/`[试听]` chips, pre-mounted audio cards, and duplicate `.agy-sidebar-media-bar` toolbar; delegate right-click menus (`file` / `image`) and "Show file location" to DSH native `PreviewFrame` / `desktopFiles`; add `.avif` support to sidebar compat previewer and align sidebar styles to DSH `TextPreview` / `ImageBody` / `LoadingIndicator` tokens.
- **Feat(gemini-app,orchestrator): gate Gemini App as an experimental opt-in channel, add unified multi-credential pool ordering, and align `agy 1.6.1` Orchestrator settings.**
  - Gate the Gemini App desktop channel behind **Experimental features** (off by default, hiding cards/entry points and avoiding host probes while disabled), with Windows isolated background desktop (`DshGeminiBg`), native UIA turn/thinking/usage integration, `--user-data-dir` multi-profile isolation, unified `credentialOrder` drag-and-drop reordering across OAuth / Gemini Key / Gemini App, and `hiddenModels`-first catalog visibility persistence.
  - Update Orchestrator Planner/Executor settings UI to display concrete `agy 1.6.1` defaults on the "Default" option and materialize the default model ID when changing effort directly.
  - Fix cross-platform Gemini App service/contract tests on Linux CI (`platform` injection + `detectedDriverKind` registration) and Windows `LOCALAPPDATA` isolation in `agy-bin-cache-heal.test.ts`.

### 中文

- **修复(client,mapper)：将全部多媒体与本地文件预览统一收敛到 DSH 原生右侧栏，并对齐原生图标、右键菜单与「显示文件位置」。**
  - 修复 `splitPendingMarkdownLink()` 在流式分块边界的暂存逻辑（覆盖尾部 `]`、行内未闭合 `[` / `![`、`<file://...>` 与 `file://localhost/...`），避免相邻本地文件/图片链接绕过 `normalizeFileLinks()` 后渲染成外链地球图标。
  - 新增 `src/client/images/native-bridge.ts` 桥接 DSH 原生 `sessions`、`contextMenus`、`desktopFiles.open` 与 16x16 原生文件类型图标；将本地图片/视频/音频/文件、toolview 缩略图与 `<agent-embed>` 点击统一经 `openMediaInSidebarOrFallback()` 打开右侧栏（仅在无右侧栏时回退灯箱/内联音频）。
  - 移除冗余的 `[预览]`/`[播放]`/`[试听]` 胶囊、前置音频卡片与重复的 `.agy-sidebar-media-bar` 工具栏；右键菜单（`file` / `image`）与「显示文件位置」委托 DSH 原生 `PreviewFrame` / `desktopFiles`；侧栏兼容预览器补齐 `.avif` 支持并对齐 DSH `TextPreview` / `ImageBody` / `LoadingIndicator` 视觉令牌。
- **新特性(gemini-app,orchestrator)：将 Gemini App 桌面端收敛为默认关闭的实验性通道、支持统一多凭证池混排，并对齐 `agy 1.6.1` Orchestrator 设置。**
  - 将 Gemini App 桌面端通道纳入**实验性功能**开关（默认关闭，关闭期间隐藏卡片/添加入口且不触发宿主探测），包含 Windows 隔离后台桌面（`DshGeminiBg`）、原生 UIA 对话/思考/用量集成、`--user-data-dir` 多实例隔离、跨 OAuth / Gemini Key / Gemini App 的统一 `credentialOrder` 拖动排序，以及基于 `hiddenModels` 优先的目录可见性持久化。
  - 更新 Orchestrator 规划（Planner）/ 执行（Executor）设置项，在「默认」选项直接展示 `agy 1.6.1` 具体默认模型与思考档位，并在默认态直接调整档位时自动落盘默认模型 ID。
  - 修复 Linux CI 下跨平台 Gemini App 服务/契约测试（注入 `platform` 并按 `detectedDriverKind` 注册驱动），以及 Windows 下 `agy-bin-cache-heal.test.ts` 的 `LOCALAPPDATA` 隔离与临时目录清理。


## 0.6.182 (2026-12-19)

### English

- **Fix(acp): prevent `bg-hold` silent-wave completion from ending a turn after an autonomous tool when the next PLANNER_RESPONSE TTFT exceeds `autonomousTextQuietMs` (issue #397).** A wave that has run any autonomous tool no longer qualifies for the 3.5 s text-quiet `silentWaveDone` path; it must settle via transcript completion, ACP text/usage completion, idle/turn caps, or process exit. This stops stale pre-hold `end_turn` results from being returned as empty completed assistant messages while agy continues working, and resets the per-wave tool flag on every wave boundary.

### 中文

- **修复(acp)：避免 `bg-hold` 的 silent-wave 在自动工具执行后、下一轮 PLANNER_RESPONSE TTFT 超过 `autonomousTextQuietMs` 时提前结束回合（issue #397）。** 只要本波执行过任何 autonomous tool，就不再走 3.5 秒静默的 `silentWaveDone` 路径，必须由 transcript 完成、ACP 文本/usage 完成、idle/turn cap 或进程退出结算；避免返回 async hold 前的陈旧 `end_turn` 而把 agy 仍在执行的后台步骤记录成空 completed 回合，并在每次 wave 边界重置工具标记。

## 0.6.181 (2026-12-19)

### English

- **Feat(models): default to Gemini Helium and fall back to Gemini 4 Hydrogen (PR #396, thanks @Ronnoc).** `agy 1.5.25+` lists `gemini-helium` (low/medium/high/xhigh) ahead of Hydrogen, so the plugin's default Gemini pick — translation, warmup, image auto-selection, `/atw`, `/btw`, and background/cross-family fallbacks — now prefers Helium and falls back to Hydrogen when the discovered catalog or account does not offer it. Explicit user model choices are preserved. Warmup recognizes Hydrogen-only accounts so they are still probed with Hydrogen instead of being parked, and plan-tier/quota checks accept Helium's description label. Orchestrator roles and the Gemini App lineup are unchanged.

### 中文

- **新特性(模型)：默认切换到 Gemini Helium，并回退到 Gemini 4 Hydrogen（PR #396，感谢 @Ronnoc）。** `agy 1.5.25+` 在 Hydrogen 之前列出 `gemini-helium`（low/medium/high/xhigh），因此插件的默认 Gemini 选择——翻译、预热、生图自动选型、`/atw`、`/btw` 以及后台/跨族兜底——现在优先使用 Helium；若发现目录或账号不提供 Helium，则回退到 Hydrogen。用户显式设置的模型保持不变。预热能识别仅列出 Hydrogen 的账号，继续用 Hydrogen 探测而不会误停车；套餐/配额描述判定也接受 Helium 标签。Orchestrator 角色与 Gemini App 阵容未改动。

## 0.6.180 (2026-12-18)

### English

- **Fix(client): support DSH 0.3.0 CSS module hash-prefix markdown classes (PR #392, thanks @bslab-cn).** Ask-list decision cards and image alt-span scanning now match `_8_ESW_markdown` / `nPIxmG_markdown _8_ESW_compact` containers while still excluding non-conversation `markdownPayload` classes.
- **Feat(client): support alphanumeric ask-list option labels while ignoring checkboxes (PR #393, thanks @bslab-cn).** `[A]`, `[B]`, `[3a]`, `[b2]`, and full-width `【C2】` labels are recognized as ask-list options, while `[x]`, `[X]`, and `[ ]` markdown checkboxes are left untouched.
- **Feat(ecosystem): safely follow in-home rule symlinks during pool sync (PR #394, thanks @bslab-cn).** Rule allowlist files that are symlinks are synced when the resolved realpath stays inside the primary root, is a regular file, and is not sensitive; out-of-root and sensitive symlink targets remain blocked.

### 中文

- **修复(client)：支持 DSH 0.3.0 CSS module 哈希前缀的 markdown 类名（PR #392，感谢 @bslab-cn）。** 决策卡与图片 alt-span 扫描现在能识别 `_8_ESW_markdown` / `nPIxmG_markdown _8_ESW_compact` 容器，同时仍排除非会话 `markdownPayload` 类。
- **功能(client)：支持字母数字 ask-list 选项标签并忽略复选框（PR #393，感谢 @bslab-cn）。** 识别 `[A]`、`[B]`、`[3a]`、`[b2]` 及全角 `【C2】`，同时不改动 `[x]`、`[X]`、`[ ]` markdown 复选框。
- **功能(ecosystem)：池同步时安全跟随主目录内规则符号链接（PR #394，感谢 @bslab-cn）。** 当解析后的真实路径位于主根、为普通文件且不敏感时才同步规则白名单文件，越界或敏感符号链接目标保持禁止。

### English

- **Feat(gemini-app): real macOS Gemini.app driver, single-owner Gemini routing, and one model lineup.** The macOS driver no longer shells out to a `cua-driver` binary that never existed: it reads the true bundle id (`com.google.GeminiMacOS`) and app version via `defaults`, and drives the live window through the system `osascript` Accessibility bridge (probe composer/model/connected folder, open a new task, set the composer `AXValue`, press 发送, press 停止). `probeCapabilities()` now reports `appRunning` / `accessibilityGranted` / `appVersion` / `activeModel` / `connectedFolder` / `detectedAccountHint` / `diagnosticError`, and the console card renders that live state instead of a hardcoded "就绪"; a disconnected desktop shows `未连接桌面端` with the real diagnostic and can never claim 当前使用.
- **Fix(gemini-app): "当前使用" is exclusive across the OAuth pool and the Gemini App channel.** `GeminiAppConfig.active` is the single Gemini-family ownership flag: **设为当前** on a Gemini App card claims it, making an OAuth account active (`/pool/set-active`) or disabling the channel clears it, and `AccountsPanel` hides the OAuth Gemini 当前使用/pin while the channel owns the route. While it is set, `AgyAdapter.stream()` delegates Gemini-family chat turns to `GeminiTaskAdapter` instead of spawning the `agy` CLI, so the card and the conversation finally agree.
- **Fix(gemini-app): correct, shared model lineup.** The provider advertised a non-existent `gemini-4-argon` desktop model. `src/common/gemini-app-models.ts` is now the only source (`gemini-4-hydrogen` / `gemini-4-neon` / `gemini-4-carbon`, with the app's own role labels), consumed by the adapter, the console model catalog and the dispatch guard.
- **Fix(gemini-app): one stable handoff directory per workspace.** `.gemini-handoff/<jobId>/` made Gemini.app raise a folder-access dialog for every task. Jobs now share `<workdir>/.gemini-handoff/` with job-scoped file names (`prompt-<job>.md`, `progress-<job>.jsonl`, `result-<job>.md`); `cleanupHandoffJob()` removes only that job's files. The folder permission is therefore asked once per workspace.
- **Fix(gemini-app): local account hint is no longer dressed up as an email.** The badge reads `本机账号 user1 (q***19)` (Gemini.app's local slot plus its own redacted hint) and explains that the real address is encrypted by the app; an explicit email can still be entered in the add form.
- **Fix(client): `OverflowMenu` and the inline editor are shared primitives** used by OAuth cards, Gemini Key cards and Gemini App cards, so per-card action menus stop diverging.

### 中文

- **特性(gemini-app)：macOS 驱动真正打通 Gemini.app、Gemini 路线单一归属、模型列表单一真源。** macOS 驱动不再调用本机根本不存在的 `cua-driver`：改为读取真实 bundle id（`com.google.GeminiMacOS`）与版本号（`defaults`），并通过系统自带 `osascript` 辅助功能桥真实操作运行中的窗口（探测输入框/模型/已挂载目录、发起新对话、写入 `AXValue`、点「发送」、点「停止」）。`probeCapabilities()` 现在返回 `appRunning` / `accessibilityGranted` / `appVersion` / `activeModel` / `connectedFolder` / `detectedAccountHint` / `diagnosticError`，控制台卡片据此渲染真实状态而不是写死的「就绪」；桌面端不可用时显示「未连接桌面端」与真实诊断，且绝不会误标「当前使用」。
- **修复(gemini-app)：「当前使用」在 OAuth 账号池与 Gemini App 通道之间互斥。** 新增 `GeminiAppConfig.active` 作为 Gemini 家族唯一归属标记：Gemini App 卡片点「设为当前」即接管，OAuth 账号被设为当前（`/pool/set-active`）或通道关闭时自动清除；归属通道时 `AccountsPanel` 隐藏 OAuth 的 Gemini「当前使用」与 pin。归属期间 `AgyAdapter.stream()` 把 Gemini 家族回合委托给 `GeminiTaskAdapter`，不再启动 `agy` CLI，卡片与会话终于一致。
- **修复(gemini-app)：模型列表修正并统一复用。** 之前 provider 宣告了桌面端并不存在的 `gemini-4-argon`。现在 `src/common/gemini-app-models.ts` 是唯一真源（`gemini-4-hydrogen` / `gemini-4-neon` / `gemini-4-carbon`，含 app 自己的角色说明），由 adapter、控制台模型目录与调度守卫共同读取。
- **修复(gemini-app)：每个工作区使用固定交接目录。** 旧布局 `.gemini-handoff/<jobId>/` 会让 Gemini.app 每个任务都弹一次目录授权。改为所有任务共用 `<workdir>/.gemini-handoff/`，文件按 jobId 命名（`prompt-<job>.md`、`progress-<job>.jsonl`、`result-<job>.md`），`cleanupHandoffJob()` 只删本任务的文件，因此每个工作区只需授权一次。
- **修复(gemini-app)：本机账号提示不再伪装成邮箱。** 徽标改为「本机账号 user1 (q***19)」（Gemini.app 的本机槽位 + 它自己的脱敏提示），并在 tooltip 说明真实邮箱由 app 加密保存；如需展示完整邮箱仍可在添加表单中手填。
- **修复(client)：`OverflowMenu` 与内联编辑器成为共享基础组件**，被 OAuth 卡片、Gemini Key 卡片与 Gemini App 卡片复用，避免各卡片操作菜单再次分叉。

## 0.6.179 (2026-12-17)

### English

- **Fix(host): resolve DSH worktree session workspaces via the `workingDirectory` service (issue #390).** `sessionWorkspace` now prefers `workingDirectory.get(session)` (DSH worktree sessions switch directories without changing `session.header.cwd`) and falls back to the legacy header cwd; `collectSessionCwds` / `activeCwds` include live workingDirectory paths alongside header paths so worktree media and `/open` confinement allow the active worktree. Spec updated in `.spec/security-hardening.md`.

### 中文

- **修复(host)：通过 `workingDirectory` 服务解析 DSH worktree 会话工作区（issue #390）。** `sessionWorkspace` 优先读取 `workingDirectory.get(session)`（DSH worktree 会话切换目录时不会修改 `session.header.cwd`），服务缺失或异常时回落到旧的 header cwd；`collectSessionCwds` / `activeCwds` 同时收录实时 workingDirectory 路径与 header 路径，使 worktree 内的媒体与 `/open` 白名单生效。规格同步到 `.spec/security-hardening.md`。

## 0.6.178 (2026-12-17)

### English

- **Fix(agy-bin): self-heal a Windows `agy` self-update that leaves `agy.exe` missing.** agy's own updater renames the running executable to `agy.exe.<FILETIME ticks>.old` and stages `.new`; the 2026-12-17 incident left the swap unfinished with a `.new` that crashes in the Go runtime (`minpc or maxpc invalid`). The resident `agy acp` kept serving from memory until the next respawn (model switch), after which every attempt failed with `AGY_NOT_INSTALLED` (115 probed locations). `resolveAgyBin()` stays a pure probe; the new `resolveAgyBinOrHeal()` falls back to `healAgyBinAfterFailedUpdate()`, which scans the install directories derived from `agyBinCandidates()` for `<exe>.<digits>.old` backups (newest ticks first), copies each candidate to a scratch executable, proves it with a real `--version` run (exit 0 + parsed version, 10 s timeout, `AGY_CLI_DISABLE_AUTO_UPDATE=1`, `windowsHide`) and only then renames it to `agy.exe`. Verification failures are left on disk and reported in `rejected`; an existing executable is never overwritten; a staged `.new` is never used as an install source and, once stale (≥ 60 s), is quarantined as `.new.corrupt-<stamp>-<pid>` while fresh ones (possibly still downloading) are left alone. Host `bin()`, warmup probes and `dsh-agy-image` all use the healing resolver, and the host logs `[agy-bin] restored agy <version> from <backup> ...`. Spec updated in `.spec/process-lifecycle.md`.

### 中文

- **修复(agy-bin)：Windows 下 `agy` 自更新中断导致 `agy.exe` 消失时自动自愈。** agy 自己的更新器会把运行中的可执行文件改名为 `agy.exe.<FILETIME ticks>.old` 并写出 `.new`；2026-12-17 实机遇到换回未完成、且留下的 `.new` 无法启动（Go runtime `minpc or maxpc invalid`）——常驻 `agy acp` 靠内存里的旧进程继续服务，直到下一次重建进程（切模型）后每一轮都报 `AGY_NOT_INSTALLED`（探测 115 个位置）。`resolveAgyBin()` 保持纯探测；新增的 `resolveAgyBinOrHeal()` 在探测为空时回退到 `healAgyBinAfterFailedUpdate()`：从 `agyBinCandidates()` 推导出的安装目录里按 ticks 新→旧找 `<exe>.<纯数字>.old` 备份，先把候选复制成同目录临时可执行文件、用真正的 `--version` 证明可运行（退出码 0 且解析出版本号，10 秒超时、`AGY_CLI_DISABLE_AUTO_UPDATE=1`、`windowsHide`），通过后才改名为 `agy.exe`；校验失败的备份原样保留并计入 `rejected`，已有可执行文件绝不覆盖；`.new` 永不作为安装源，且仅在过期（≥ 60 秒）时改名为 `.new.corrupt-<时间戳>-<pid>` 隔离，新鲜的（可能仍在下载）不触碰。宿主 `bin()`、warmup probe 与 `dsh-agy-image` 都改走自愈解析器，宿主恢复成功时打印 `[agy-bin] restored agy <版本> from <备份> ...`。规格同步到 `.spec/process-lifecycle.md`。

## 0.6.177 (2026-12-17)

### English

- **Fix(quota,models,client): eliminate phantom Argon rows and stale Pro catalogs after Pro → Free downgrade.** `accountHasArgon()` and `collectPlanTierEvidence()` now reject `free`/`plus` tiers, explicit `Gemini 4 Hydrogen`-only group descriptions, and stale pre-downgrade `quotas.argon` timestamps; `AccountsPanel` never renders an empty `Argon · —` bar without a dedicated `quotas.argon` bucket; `buildAccountModelRows()` hides `Orchestrator (Argon)` on starter/Hydrogen-only cards; `setAccountPlanTier()`, REST `no_summary_access` downgrade paths, `runBootHygiene()`, and `ModelCatalog.invalidateAccount()` purge leftover Argon state and stale Pro catalogs automatically.
- **Feat(acp): multiplex bridged sessions under `mcpConfigScope: acp` (PR #380 thanks @ZhangjiaxinGZS).** Compatible sessions on the same account now share a single ACP process with per-session HMAC routes, step-scoped tool authorization, and `AcpMcpSessionCaches.hold()` protection across in-flight `openSession()` calls (issue #388).
- **Fix(mcp): reversible >64-char tool aliasing in schema doctor (issue #387) & step-scoped skill catalog forwarding (PR #375 thanks @ZhangjiaxinGZS).** `mcp-sanitize-shim` transparently shortens `mcp_<server>_<tool>` declarations exceeding Gemini's 64-character limit and restores original names on `tools/call`; non-auxiliary turns exposing DSH `skill` receive the inline catalog even when `forwardSystemPrompt=false`, with Windows `context-transfer-file` `utimes` compatibility fixed.
- **Perf & DX: async maintenance sweeps (PR #368 thanks @xiaobaifly7), `askDefaultEffort` (PR #366 thanks @xiaobaifly7), and coalesced pool writes.** Deferred maintenance sweeps run with `fs/promises` and stop cleanly on dispose/reaping; `agy_ask` honors `askDefaultEffort` when no effort is named; `AccountPoolManager.batch()` coalesces multi-step quota/hygiene writes into a single atomic `pool.json` persist.

### 中文

- **修复(quota,models,client)：彻底清除 Pro 降级 Free 后的幽灵 Argon 栏与陈旧 Pro 目录残留。** `accountHasArgon()` 与 `collectPlanTierEvidence()` 现在否决 `free`/`plus` 套餐、仅含 `Gemini 4 Hydrogen` 的组描述及早于 `quotas.google` 的旧 `quotas.argon` 时间戳；`AccountsPanel` 禁止在缺少 `quotas.argon` 账本时渲染空的 `Argon · —` 配额栏；`buildAccountModelRows()` 对 Starter/仅 Hydrogen 账号隐藏 `Orchestrator (Argon)`；`setAccountPlanTier()`、REST `no_summary_access` 降级路径、`runBootHygiene()` 与 `ModelCatalog.invalidateAccount()` 自动清除残留 Argon 状态并失效旧 Pro 模型目录。
- **特性(acp)：`mcpConfigScope: acp` 下同账号多会话进程复用（PR #380，感谢 @ZhangjiaxinGZS）。** 同账号且启动参数兼容的会话可共享同一 ACP 进程，结合会话级 HMAC 路由、步骤作用域工具授权与 `openSession()` 期间的 `AcpMcpSessionCaches.hold()` 打开期护栏（issue #388）避免并发误删缓存。
- **修复(mcp)：schema doctor 超过 64 字符工具名可逆别名映射（issue #387）与按步骤暴露技能目录（PR #375，感谢 @ZhangjiaxinGZS）。** `mcp-sanitize-shim` 对超长 `mcp_<server>_<tool>` 工具名生成防冲突短别名并在 `tools/call` 入站时透明还原；暴露 DSH `skill` 的非辅助步骤即使 `forwardSystemPrompt=false` 也内联发送技能目录，并修复 Windows 下 `context-transfer-file` 的 `utimes` `EPERM` 兼容问题。
- **性能与配置：异步维护清扫（PR #368，感谢 @xiaobaifly7）、`askDefaultEffort`（PR #366，感谢 @xiaobaifly7）与池写盘合并。** 后台维护改用 `fs/promises` 并支持在退出/收割阶段安全中止；`agy_ask` 支持 `askDefaultEffort` 配置；`AccountPoolManager.batch()` 将单次刷新/自检中的多次状态变更合并为单次原子 `pool.json` 写盘。

## 0.6.176 (2026-12-17)

### English

- **Fix(mcp): preserve unreadable MCP config and retry failed restores (issue #379, PR #384 thanks @yuxuan-fan).** MCP config/ecosystem sync now distinguishes missing files (only `ENOENT` may initialize) from unreadable/truncated/BOM-prefixed files, preserving original bytes with a warning instead of overwriting settings. Failed restores keep one deduplicated pending record per `(file, key)` and retry on later syncs/teardown, including while the bridge is disabled/absent; active schema-doctor wrappers are undone when a target leaves the configured scope or the shim disappears; rejected writes are not marked registered. Spec updated in `.spec/security-hardening.md`.

### 中文

- **修复(mcp)：保留不可读的 MCP 配置并重试失败的恢复（issue #379，PR #384，感谢 @yuxuan-fan）。** MCP 配置与生态同步现在区分“文件不存在”（仅 `ENOENT` 才允许初始化）与“存在但不可读/截断/带 BOM”，后者保留原字节并告警而不是覆盖设置。失败的恢复按 `(file, key)` 去重保留一条待恢复记录，在后续同步/退出时重试，即使 bridge 已禁用/不存在也会重试；目标移出当前 `mcpConfigScope` 或 shim 消失时会撤销活跃的 schema-doctor 包装；写入被拒绝不会误记为已注册。规格已同步到 `.spec/security-hardening.md`。

## 0.6.175 (2026-12-17)

### English

- **Fix(acp): key resident session reuse by normalized MCP config fingerprint (#378, PR #383 thanks @yuxuan-fan).** A cached ACP session is reused only when its normalized MCP server config matches (key/server/env order-insensitive, `args` order-sensitive, excluding the hot-swappable `DSH_MCP_ROUTE`); on mismatch the stale session is confirmed-closed and reopened with the new catalog, and an unconfirmed close fails closed instead of serving stale tools. Only a truncated hash prefix is logged, never config plaintext.
- **Fix(bridge): surface the Full access approval-preset trap in the bridge diagnostic (PR #385 thanks @yuxuan-fan).** When the subagent relay is fully configured (`mcpBridge` + `mcpUseHostToolPolicy` + `acp` + `host-only`) and subagent tools are present, `bridgeDiagnostic.approvalPresetHint` warns that DSH's Full access preset (`approval: never`) auto-denies approval-requiring bridged calls and points to an approval-enabled preset such as Workspace Write. No security default or approval policy was changed.

### 中文

- **修复(acp)：按规范化 MCP 配置指纹复用常驻会话（#378，PR #383，感谢 @yuxuan-fan）。** 仅当规范化后的 MCP server 配置一致时才复用缓存的 ACP 会话（对 key/server/env 顺序不敏感、`args` 顺序敏感、忽略可热切换的 `DSH_MCP_ROUTE`）；配置变化时先确认关闭旧会话再用新目录重开，关闭无法确认则 fail-closed，绝不继续提供陈旧工具目录。日志仅记录截断哈希，不泄露配置明文。
- **修复(bridge)：在桥接诊断中提示 Full access 审批预设陷阱（PR #385，感谢 @yuxuan-fan）。** 当 subagent relay 完整配置（`mcpBridge` + `mcpUseHostToolPolicy` + `acp` + `host-only`）且存在 subagent 工具时，`bridgeDiagnostic.approvalPresetHint` 会提示 DSH 的 Full access 预设（`approval: never`）会自动拒绝需要审批的桥接调用，并指向 Workspace Write 等启用审批的预设；未改变任何安全默认值或审批策略。

## 0.6.174 (2026-12-17)

### English

- **Fix(provider): keep compaction-card context overhead accurate on resumed and multi-step fresh turns (issue #373 follow-up, PR #381 thanks @yuxuan-fan).** `lastContextOverheadTokens` is now measured only on a fresh conversation (where the prompt carries everything sent) and from the turn's **first** measured step usage rather than a later tool-expanded step; resumed turns preserve the overhead measured when the conversation was fresh. This stops the history itself from being recorded as fixed overhead and fixes cards that reported `afterTokens > beforeTokens` (e.g. `29.9k → 31.4k, -0%`).

### 中文

- **修复(provider)：让压缩卡片的上下文开销在续跑与多步新会话中保持准确（issue #373 后续，PR #381，感谢 @yuxuan-fan）。** `lastContextOverheadTokens` 现在只在新会话（prompt 携带全部发送内容）测量，并取该回合**首个**实测 step usage 而不是被工具输出撑大的后续 step；续跑回合保留新会话时测得的固定开销。这样历史内容不会被误记为固定开销，也修复了卡片出现 `afterTokens > beforeTokens`（如 `29.9k → 31.4k, -0%`）的问题。

## 0.6.173 (2026-12-16)

### English

- **Fix(provider): report accurate compaction-card `afterTokens` (issue #373).** `afterTokens` now combines a CJK-aware prompt token estimate (ASCII ~3.5 chars/token, non-ASCII ~1 token per UTF-16 unit) with the fixed context overhead measured on the previous confirmed turn (`lastInputTokens − estimated prompt`: agy system prompt, built-in tools and DSH MCP schemas), persisted on the binding across success/failure/interim writes. Prompts with CJK text no longer read as artificially tiny after compaction, and the card now tracks the real post-compaction context size instead of only the user prompt. Assistant prose quoting fenced `<compacted-summary>` examples is also excluded from compaction-artifact detection (building on v0.6.172's tool-result and keyword exclusions).

### 中文

- **修复(provider)：让压缩卡片的 `afterTokens` 反映真实上下文规模（issue #373）。** `afterTokens` 现在由 CJK 感知的 prompt token 估算（ASCII 约 3.5 字符/token，非 ASCII 每个 UTF-16 码元约 1 token）加上上一确认回合实测的固定上下文开销（`lastInputTokens − 估算 prompt`：agy 系统提示、内置工具与 DSH MCP tool schemas）组成，并随绑定在成功/失败/early binding 写入间保留。含中文的 prompt 不再被严重低估，卡片也能反映压缩后的真实上下文大小而不只是用户问题。同时排除助手正文中 fenced code block 引用的 `<compacted-summary>` 示例（在 v0.6.172 排除工具结果与关键词提及的基础上）。

## 0.6.172 (2026-12-16)

### English

- **Fix(provider,acp): eliminate false compaction loops triggered by `read_file` on `context-transfer` digests and in-place tool pruning.** `compactionSurface()` and `hasCompactionArtifact()` now ignore `tool` / `tool-result` messages when identifying `<compacted-summary>` or `compact-checkpoint` artifacts (while still counting their characters toward surface-shrink detection), and `buildDigest()` / `buildCompactionPrompt()` neutralize historical `<compacted-summary>` tags into `[compacted-summary]`. In-place `compaction/prune` shrinks no longer re-scrape stale checkpoint summaries or report synthetic `items=1` drops, and `persistInterimAcpBinding()` preserves `lastSurfaceChars` and `lastCompactionKey`.
- **Fix(provider,host,acp): preserve earlier unresolved requests during mid-turn (`next-step`) steers.** When a user sends follow-up message(s) while the current turn is still executing tool steps (`binding.interrupted !== true` and no completed non-tool-call assistant reply in between), `acquireSessionOwnership()` now supersedes the in-flight run without setting `binding.interrupted = true`, injects `MID_TURN_STEER_NOTICE` instead of the `"do not continue"` `INTERRUPTION_NOTICE`, and `buildChatPromptText()` carries all unresolved human messages in the turn together. Fresh ACP sessions also seed their interim `lastMessageCount` and surface watermarks from `input.messages` on first output instead of `0`, preventing mid-turn steers from re-packing prior turns into a `foreign` `[CURRENT REQUEST — answer this and only this]` wrapper. Manual Stops and full-task replacements retain the existing `INTERRUPTION_NOTICE` isolation.

### 中文

- **修复(provider,acp)：消除读取 `context-transfer` 与工具结果原地剪枝导致的假压缩循环。** `compactionSurface()` 与 `hasCompactionArtifact()` 在识别 `<compacted-summary>` / `compact-checkpoint` 时严格排除 `tool` / `tool-result` 消息（字符总长仍计入表面收缩检测），`buildDigest()` 与 `buildCompactionPrompt()` 也会将历史摘要标签中性化为 `[compacted-summary]`；纯 `compaction/prune` 原地裁剪不再回溯抓取旧检查点摘要或显示虚假 `items=1`；`persistInterimAcpBinding()` 同步保留 `lastSurfaceChars` 与 `lastCompactionKey`。
- **修复(provider,host,acp)：在同回合插话（`next-step` steer）时保留本回合前面未答完的用户消息。** 当同一回合仍在执行工具步骤期间用户追加插话（`binding.interrupted !== true` 且中间没有完成的非 `tool-call` 助手回复），`acquireSessionOwnership()` 会先通过 `ActiveRunTracker.supersede()` 标记旧进程已被替代而不写入 `interrupted: true`，注入 `MID_TURN_STEER_NOTICE` 替代要求放弃旧任务的 `INTERRUPTION_NOTICE`，并由 `buildChatPromptText()` 将本回合所有未解决的用户消息一并送达模型；新建 ACP 会话首帧落盘临时绑定时按初始 `input.messages` 初始化水位而非 `0`，避免插话把前序轮次重新打成 `foreign` 摘要并用 `[CURRENT REQUEST — answer this and only this]` 屏蔽前问。手动点 Stop 或整段换任务仍保留原有 `INTERRUPTION_NOTICE` 隔离。

## 0.6.171 (2026-12-15)

### English

- **Fix(acp,host): harden session/PTC serializers, identity gate and process lifecycle.** Aborting a queued session claim or `run_code` waiter no longer removes the queue head while the active holder is still running, so per-session `session/resume` and per-runtime PTC calls stay mutually exclusive. The ACP identity gate re-reads the process log on every session and the shared probe no longer latches a verdict after an aborted/inconclusive probe. `AcpProcess.close()` now keeps the child until its close event (a late request fails instead of respawning a child the old close handler would wipe) and spawn errors emit `exit` only once.
- **Fix(background): make long one-shot schedule timers safe and bound watcher state.** Delays above the 32-bit `setTimeout` ceiling are re-armed in chunks until the real deadline, `DurationSeconds` is clamped to 366 days, and per-session dedup collections plus idle session bookkeeping are bounded. TTL documentation now distinguishes task/ACP watches from one-shot schedule timers.
- **Fix(client): keep streaming, decision cards, composer retries and lightbox lifecycle consistent.** The shared MutationObserver observes `characterData` (text-node streaming updates trigger the debounced scanners), inline `[1]…` conversion skips React-owned paragraphs so reconciliation is never corrupted, failed auto-submit rolls back its own composer payload, orphan legacy decision cards are removed when their list disappears or becomes an ask-list, and the lightbox acquires overlay suspension and closes on plugin dispose.
- **Fix(translation,quota,credentials): align failure handling with the pool policy.** The warm translation worker skips `gemini_api_key` mode and returns `null` without an eligible OAuth account so the adapter waterfall can use credits/keys; model-scoped 429s cool only that model, validation-required and authoritative OAuth failures quarantine immediately. Cached OpenAI quota rows are cleared only by complete/authoritative CLI or REST snapshots, and transient primary-identity verification failures surface as retryable network errors instead of marking healthy accounts `authRequired`.
- **Fix(client,host): normalize Windows hybrid `</D:/...>` Markdown links and images (issue #369).** The streaming normalizer now strips leading slashes before Windows drive letters for both `[label](...)` and `![alt](...)`, preserving CommonMark angle brackets and spaces. Client path normalization also drops leading slashes before drives without requiring `file://`, and failed-image alt spans accept angle-bracketed destinations and DSH 0.3's localized `<failed label> · <alt>` fallback text so local preview cards recover on Windows.
- **Perf(media): non-blocking FFmpeg/VideoToolbox discovery and safer transcode fallback (PR #342, thanks @bslab-cn).** Media compatibility discovery no longer blocks the host event loop: binary/VideoToolbox probes are async, shared via cached promises with a generation guard, and fall back to line-anchored `ffmpeg -i` parsing when `ffprobe` is missing. macOS tries `h264_videotoolbox` first, then retries `libx264` with a distinct temp path and one shared deadline budget; timed-out children escalate `SIGTERM` → `SIGKILL` and settle only after exit, with exception-safe temp cleanup. Windows WinGet scan errors fall back to `C:\ffmpeg\bin`, and POSIX-only timeout tests are portable.
- **Docs/spec:** register `/agy quota-poll`, fix documented `/agy config …` command spellings, and align `translateEffort` default, model lineup, startup probe, wakeup/TTL and scoped-process-cap wording with the implementation; README no longer advertises DSH PTC `run_code` bridging.
- **Fix(client): harden streamed ask-lists, decision chips and question-card submission (PR #339, thanks @dawangjiaowolaixunshan-dot).** Scans are scoped to conversation Markdown, mixed lists no longer trigger infinite refreshes, multi-select hints stop at question boundaries, removed/degraded options reconcile selection state, and collapsed lists tear down stale bars/listeners. Composer submission now requires observable send evidence instead of treating disabled/disconnected inputs as success. Question cards prune stale streamed/cache selections, preserve textless inline content, and keep timers/listeners bounded. Tests and `.spec/client-scanner.md` are updated.

### 中文

- **修复(acp,host)：加固会话/PTC 序列化、身份门与进程生命周期。** 排队中的 session claim 或 `run_code` 等待者取消时不再删除仍被当前持有者使用的队列头，保证同一 ACP 会话的 `session/resume` 与同一 PTC runtime 的调用互斥。ACP 身份门每次都会重读进程日志，共享探针不会在取消或无法取证的探测后永久放行。`AcpProcess.close()` 保留子进程直到 close 事件（迟到请求直接失败而非重生一个随后会被旧 close 回调清空的新子进程），spawn 错误只发出一次 `exit`。
- **修复(background)：让超长一次性 schedule 定时器安全并约束 watcher 状态。** 超过 32 位 `setTimeout` 上限的延迟分段重排到真实截止时间，`DurationSeconds` 上限 366 天，每会话去重集合与空闲会话簿记均有上界；TTL 文档区分任务/ACP 观察与一次性 schedule 定时器。
- **修复(client)：保持流式扫描、决策卡片、composer 重试与 Lightbox 生命周期一致。** 共享 MutationObserver 观察 `characterData`（文本节点流式更新也会触发去抖扫描），行内 `[1]…` 转换跳过 React 拥有的段落避免破坏 reconciliation，自动提交失败会回滚自己写入的 composer 内容，legacy 决策卡片在列表消失或转为 ask-list 后被清理，Lightbox 打开时挂起扫描器并在插件卸载时立即关闭。
- **修复(translation,quota,credentials)：让失败处理与号池策略一致。** 常驻翻译 worker 在 `gemini_api_key` 模式跳过，无可用 OAuth 账号时返回 `null` 交给 adapter 的 credits/key 瀑布流；模型级 429 只冷却该模型，validation-required 与权威 OAuth 失败立即隔离。缓存的 OpenAI 配额行只被完整且权威的 CLI/REST 快照清除；主账号身份在线核验的瞬时网络失败抛可重试网络错误，不再把健康账号标成 `authRequired`。
- **修复(client,host)：规范化 Windows 混合写法 `</D:/...>` 的 Markdown 链接与图片（issue #369）。** 流式归一化现在会同时处理 `[label](...)` 与 `![alt](...)`，去掉盘符前的冗余斜杠并保留 CommonMark 尖括号与其中空格；客户端路径归一化无需 `file://` 也会去掉盘符前导斜杠；图片失败回退占位符支持尖括号目标路径与 DSH 0.3 的本地化「`<失败标签> · <alt>`」文本，恢复 Windows 本地预览卡片。
- **性能(media)：非阻塞的 FFmpeg/VideoToolbox 探测与更安全的转码回退（PR #342，感谢 @bslab-cn）。** 媒体兼容探测不再阻塞宿主事件循环：二进制与 VideoToolbox 探测改为异步，共享 Promise 缓存并带代数失效保护，缺少 `ffprobe` 时回退到行锚定的 `ffmpeg -i` 解析。macOS 优先 `h264_videotoolbox`，失败时使用独立临时路径与共享总超时预算回退 `libx264`；超时子进程 `SIGTERM` → `SIGKILL` 升级并在退出后收尾，临时文件异常安全清理。Windows WinGet 扫描失败回退 `C:\ffmpeg\bin`，POSIX 专用超时测试可在各平台运行。
- **文档/规格：** 注册 `/agy quota-poll`，修正文档中 `/agy config …` 命令写法，并同步 `translateEffort` 默认值、模型阵容、启动探测、wakeup/TTL 与 scoped 进程上限等说明；README 不再宣传 DSH PTC `run_code` 桥接。
- **修复(client)：加固流式 ask-list、decision chips 与问题卡片提交（PR #339，感谢 @dawangjiaowolaixunshan-dot）。** 扫描严格限制在对话 Markdown 容器；混合列表不再无限刷新；多选提示在题目边界停止；删除或降级的选项会同步选择状态；列表坍塌会清理旧操作栏与监听器。composer 提交现在要求可观察的发送证据，不再把 disabled/disconnected 当作成功。问题卡片会裁剪流式/缓存中的陈旧选择，保留无文本行内内容，并约束定时器与监听器数量。测试与 `.spec/client-scanner.md` 已同步更新。

## 0.6.170 (2026-12-15)

### English

- **Fix(host): preserve valid workspace paths and fail closed on invalid one-shot cwd values (PR #340, thanks @dawangjiaowolaixunshan-dot).** Explicit `cwd` / configured `workspaceRoot` values are validated as directories before file inlining or spawning. Exact existing paths, including legitimate trailing-space directories on POSIX, are preserved; trimmed fallbacks are attempted only on `ENOENT` / `ENOTDIR`. Missing, regular-file or inaccessible explicit paths no longer silently inherit the DSH host cwd. Slash/BTW resolution falls through stale configured roots to a valid session cwd, and validated directories are physically canonicalized with native `realpath` so spawn cwd and `inlineFiles()` confinement agree on symlink + `..` paths.
- **Test:** make the cwd regression suite portable on Windows: directory junctions cover symlink escape without requiring Developer Mode, the POSIX-only junction + `..` case is skipped explicitly, and the spawn integration uses a normal Windows directory because CreateProcess rejects trailing-space cwd values.

### 中文

- **修复(宿主)：保留有效工作区路径，并对无效的一次性 cwd 失败关闭（PR #340，感谢 @dawangjiaowolaixunshan-dot）。** 显式 `cwd` / 配置的 `workspaceRoot` 会在文件内联或启动子进程前验证为目录。POSIX 上合法的尾随空格目录保持原样，仅在 `ENOENT` / `ENOTDIR` 时尝试去空格回退。缺失、普通文件或不可访问的显式路径不再静默继承 DSH 宿主 cwd。斜杠命令与 BTW 解析会从过期配置根回退到有效会话 cwd；验证后的目录通过原生 `realpath` 物理规范化，确保 spawn cwd 与 `inlineFiles()` 在 symlink + `..` 路径上的 confinement 一致。
- **测试：** cwd 回归套件适配 Windows：用目录 junction 覆盖符号链接逃逸且无需 Developer Mode，POSIX 专用的 junction + `..` 用例显式跳过；spawn 集成在 Windows 上使用普通目录，因为 CreateProcess 拒绝尾随空格 cwd。

## 0.6.169 (2026-12-14)

### English

- **Feat(wakeup): enable `backgroundWakeup` by default for consistent cross-turn delivery.** Scheduled timers, detached background tasks, subagents, and persistent ACP updates now wake idle DSH sessions out of the box (still configurable via Settings, `/agy wakeup off`, or `DSH_AGY_BACKGROUND_WAKEUP=0`).
- **Fix(background,acp): recognize ACP `"Run schedule"` tool calls and preserve long one-shot timers.** Unified `isScheduleToolName()` across ACP turn release, background extraction, watchdog, mirror presenters, and toolview cards so `"Run schedule"` is handled identically to `schedule`; removed the `Math.min(delayMs, ttlMs)` truncation in `BackgroundWakeWatcher` and kept `st.schedules` alive across `pollAll()` sweeps so timers longer than `backgroundWakeupTtlMinutes` fire at their full delay.
- **Fix(background,host): prevent non-human continuations from clearing timers and retry transient `resolveAgent` errors.** Added `isRealHumanTurnStart()` in `prompt-identity.ts` so tool-result continuations and synthetic harness messages no longer trigger `onHumanTurn` to wipe pending timers/watches; added a bounded 250 ms retry when `sessionController.resolveAgent` throws transiently and logged dropped notices if an agent remains unavailable.

### 中文

- **新增(wakeup)：默认开启 `backgroundWakeup` 跨回合后台自动唤醒。** 定时任务到期、后台命令、子代理完成及 ACP 常驻推送默认即可自动唤醒空闲的 DSH 会话（仍可通过设置页、`/agy wakeup off` 或 `DSH_AGY_BACKGROUND_WAKEUP=0` 关闭）。
- **修复(background,acp)：统一识别 ACP 的 `"Run schedule"` 标题并保留长一次性定时器完整延时。** 抽出共享 `isScheduleToolName()` 覆盖 ACP 回合释放、信号提取、看门狗、工具卡镜像与前端视图，使 `"Run schedule"` 与 `schedule` 行为一致；移除 `BackgroundWakeWatcher` 中 `Math.min(delayMs, ttlMs)` 截断并在 `pollAll()` 保活未到期 `st.schedules`，确保超过 `backgroundWakeupTtlMinutes` 的定时不会提前误触发。
- **修复(background,host)：避免非人类续跑消息误清定时器，并为 `resolveAgent` 增加瞬时异常重试。** 新增 `isRealHumanTurnStart()` 排除工具结果续跑与宿主合成消息对 `onHumanTurn` 的误触发；在 `sessionController.resolveAgent` 瞬时抛错时自动 250 ms 重试一次，并在会话仍不可用导致丢弃待发通知时记录日志。

## 0.6.168 (2026-12-14)

### English

- **Fix(MCP): bound `read_image` attachment reads end to end.** The bridge now skips known-oversized refs before I/O, caps candidate attachment reads at 16, and never retains rejected buffers in the per-call cache. The disk fallback uses asynchronous `stat`/`readFile` with a 20 MiB cap instead of blocking the host with `readFileSync`.
- **Fix(client): cap lightbox clipboard rasterization at 32 megapixels.** Large decoded images no longer allocate unbounded canvases; PNGs fall back to raw fetch pass-through, while unsupported oversized conversions fail explicitly.
- **Fix(client): `enhanceMediaLinks=false` now disables already-bound image/video/file/audio handlers.** Existing enhanced links honor the live opt-out instead of continuing to intercept clicks until reload.
- **Docs:** align the MCP configuration guide with DSH 0.3 PTC behavior: raw `run_code` is intentionally hidden and rejected; use the native preset for individual DSH tools.
- **Test:** isolate the low-quota image CLI test from the developer's real `DSH_HOME`.

### 中文

- **修复(MCP)：端到端限制 `read_image` 附件读取。** 桥接现在在 I/O 前跳过已知超限引用，将候选附件读取限制为 16 次，并确保被拒绝的缓冲区不留在单次调用缓存中。磁盘回退改用异步 `stat`/`readFile` 并设 20 MiB 上限，不再用 `readFileSync` 阻塞宿主。
- **修复(客户端)：灯箱剪贴板栅格化限制为 32 兆像素。** 大图不再分配无界 canvas；PNG 回退到原始 fetch 透传，无法转换的超限格式明确报错。
- **修复(客户端)：`enhanceMediaLinks=false` 同时禁用已绑定的图片/视频/文件/音频处理器。** 已增强链接实时遵守关闭开关，不再持续拦截点击直到刷新。
- **文档：** 统一 MCP 配置指南与 DSH 0.3 PTC 行为：原始 `run_code` 被有意隐藏并拒绝；需要 AGY 单独调用 DSH 工具时使用 native preset。
- **测试：** 将低额度图片 CLI 测试与开发者真实 `DSH_HOME` 隔离。

## 0.6.167 (2026-12-14)

### English

- **Fix(MCP): forward DSH 0.3 `read_image` attachment content to the model (issue #362).** DSH 0.3 returns image blocks as attachment references (`{ type:'image', attachment:{ attachmentId, mediaType, … } }`) rather than inline base64. The reverse bridge now resolves those references through the host attachment reader, converts them to native MCP `image` blocks, and preserves the accompanying text metadata. Direct content and `additionalContexts` are supported, legacy inline images still pass through, and forwarding is bounded to 8 images / 20 MiB per call with fail-closed text fallback when an image cannot be read.

### 中文

- **修复(MCP)：把 DSH 0.3 `read_image` 的附件图像内容传给模型（issue #362）。** DSH 0.3 的图片块使用附件引用（`{ type:'image', attachment:{ attachmentId, mediaType, … } }`），不再是内联 base64。反向桥现在通过宿主附件读取器解析引用，转换为原生 MCP `image` 块，并保留随附的文本元数据。支持直接 `content` 与 `additionalContexts`，旧版内联图片保持兼容；每次调用最多转发 8 张图片 / 20 MiB，读取失败时失败关闭为文本。

## 0.6.166 (2026-12-13)

### English

- **Perf(startup): cache agy versions and keep quota/catalog readiness independent of the boot probe (issue #358).** The startup version/catalog probe now runs asynchronously without the fixed 4-second delay, and the quota poller no longer waits for it before the first refresh. Successful `agy --version` results are cached in `<stateDir>/agy-version-cache.json` keyed by binary path, mtime and size, so unchanged binaries skip the cold spawn; changed binaries re-probe normally. New `bootProbeEnabled` / `DSH_AGY_BOOT_PROBE_ENABLED` (default `true`) can disable startup preheating entirely while preserving on-demand version resolution.

### 中文

- **优化(startup)：缓存 agy 版本，并让配额/目录就绪不再等待启动探测（issue #358）。** 启动版本/目录探测现在异步执行，不再固定延迟 4 秒；配额轮询器也不再等待它完成才进行首次刷新。成功的 `agy --version` 结果会按二进制路径、mtime 与大小写入 `<stateDir>/agy-version-cache.json`，二进制未变时跳过冷启动 spawn，变化后正常重新探测。新增 `bootProbeEnabled` / `DSH_AGY_BOOT_PROBE_ENABLED`（默认 `true`），可完全关闭启动预热，同时保留按需版本解析。

## 0.6.165 (2026-12-13)

### English

- **Fix(client): align the Antigravity Settings navigation label with sibling rows (issue #357).** The host's fallback gear was hidden, but its zero-width `navIcon` flex item remained in layout and consumed a second 8px gap beside the injected `::before` logo. The emptied icon slot is now removed from layout, so the logo-to-label spacing matches Skills, Models, Usage and other Settings rows.

### 中文

- **修复(client)：让设置导航中的 Antigravity 文字与其它行对齐（issue #357）。** 宿主兜底齿轮虽然被隐藏，但零宽 `navIcon` flex 子项仍留在布局中，在注入的 `::before` logo 旁边多占了一个 8px 间距。现在已隐藏的图标容器会移出布局，logo 与文字的间距和技能、模型、费用等设置行一致。

## 0.6.164 (2026-12-13)

### English

- **Perf(client): make lightbox image copying reliable with a decoded-canvas fast path (PR #341, thanks @dawangjiaowolaixunshan-dot).** When a same-origin `<img>` is already available, the clipboard path now awaits `img.decode()` before rasterizing, avoiding blank PNGs from pending or undecodable images. Decode/canvas/taint failures fall back to `fetch`, while clipboard permission/focus/write failures propagate directly without a redundant fetch or second write. The fast path intentionally re-encodes pixels as PNG and drops ancillary metadata; the fetch fallback still passes raw PNG payloads through untouched.

### 中文

- **优化(client)：用已解码 canvas 快速路径提升灯箱图片复制的可靠性（PR #341，感谢 @dawangjiaowolaixunshan-dot）。** 当已有同源 `<img>` 时，复制路径会先等待 `img.decode()` 再栅格化，避免图片尚未解码或解码失败时写入空白 PNG。解码、canvas 或跨源污染失败会回退到 `fetch`；剪贴板权限、焦点或写入失败则直接返回，不再触发多余请求或第二次写入。快速路径会有意将像素重新编码为 PNG 并丢弃附属元数据；fetch 回退仍保持原始 PNG 字节不变。

## 0.6.163 (2026-12-13)

### English

- **Feat(MCP): add `mcpEagerTools` pins and expose the eager/lazy/pruned tool split (issues #353, #354).** `mcpEagerTools` / `DSH_AGY_MCP_EAGER_TOOLS` accepts a comma-separated list of extra tools to request eager on AGY 1.5.26+ and protect from legacy size pruning. Pins remain bounded by the existing 1,500-token / 5,400-byte eager caps, are prioritized after mode entry points, and are logged if they do not fit. Empty pins preserve current behavior. The bridge now logs eager, lazy and pruned names (capped at 40 per category) only when the split changes, names tools in the legacy degraded branch, and exposes the full latest split through `/status.mcpToolReport`. Reporting does not change the model-facing catalog.

### 中文

- **新增(MCP)：支持 `mcpEagerTools` 预加载固定列表，并公开 eager/lazy/pruned 工具分布（issue #353、#354）。** `mcpEagerTools` / `DSH_AGY_MCP_EAGER_TOOLS` 接受逗号分隔的工具名，在 AGY 1.5.26+ 请求额外预加载，并在旧版溢出保护中避免被按大小裁剪。固定列表仍受 1,500 token / 5,400 字节上限约束，优先级仅次于模式入口；无法放入时会记录日志。空列表保持现有行为。桥接现在仅在工具分布变化时记录 eager、lazy、pruned 名称（每类最多 40 个），旧版降级分支也会列出被裁剪工具，并通过 `/status.mcpToolReport` 暴露完整最新分布。报告本身不改变模型看到的工具目录。

## 0.6.162 (2026-12-12)

### English

- **Feat(quota): add a per-pool `lowQuotaCooldown` opt-out for proactive low-quota rotation (issue #349, PR #350, thanks @Joey0609).** The new setting defaults to `true`, preserving the existing 5h ≤ 10% / weekly ≤ 5% pre-cooldown behavior. When disabled, accounts are no longer excluded or rotated early for low cached quota; real family/model 429 cooldowns remain authoritative. Policy is instance-scoped through `AccountPoolManager` getters and explicit parameters across host routing, waterfall selection, countdowns, quota refresh, warmup, session views, the `dsh-agy-image` CLI, and UI status. Supports `DSH_AGY_LOW_QUOTA_COOLDOWN`, `/plugins/agy-link/config`, and the Scheduling & Warmup panel.

### 中文

- **新增(quota)：按账号池实例配置 `lowQuotaCooldown`，可关闭低额度主动轮换（issue #349、PR #350，感谢 @Joey0609）。** 新配置默认 `true`，保持现有 5h ≤ 10% / 周 ≤ 5% 预冷却行为。关闭后不再因缓存配额过低提前排除或切号；真实族级/模型级 429 冷却仍然优先。策略通过 `AccountPoolManager` getter 与显式参数隔离到各实例，并覆盖宿主路由、瀑布流选号、倒计时、配额刷新、预热、会话视图、`dsh-agy-image` CLI 与 UI 状态。支持 `DSH_AGY_LOW_QUOTA_COOLDOWN`、`/plugins/agy-link/config` 与「调度与预热」面板。

## 0.6.161 (2026-12-12)

### English

- **Fix(MCP): support DSH 0.3 root registries while keeping PTC and recursive-tool boundaries fail-closed (PR #347, thanks @ZhangjiaxinGZS).** DSH 0.3 exposes root tools through `getAll(agent)` instead of `ToolsService.schemas`. Discovery and dispatch now intersect live root definitions with the exact step declarations, honor `toolStep.declares()` identity on replacement, preserve active handoffs, and recheck the request's original scope/allowlist ceiling at dispatch, retry and deferred activation. Raw `run_code` is omitted and rejected whenever `toolStep` or a root registry is present, preventing nested SDK calls from bypassing the `agy_ask` / `agy_tool` / `agy_image` denylist; DSH 0.2.2 retains its filtered `toolSet` path. Prompt routing uses the same projected catalog, and an offline DSH 0.3 native/PTC integration probe is included.

### 中文

- **修复(MCP)：支持 DSH 0.3 根工具注册表，同时让 PTC 与递归工具边界保持失败关闭（PR #347，感谢 @ZhangjiaxinGZS）。** DSH 0.3 通过 `getAll(agent)` 暴露根工具，不再使用 `ToolsService.schemas`。现在发现与执行会把实时根定义与当前步骤声明求交，在替换时依据 `toolStep.declares()` 校验声明身份，保留活跃接管，并在执行、重试与延迟激活时重新检查请求最初的 scope/allowlist 上限。只要存在 `toolStep` 或根注册表，就会隐藏并拒绝原始 `run_code`，防止嵌套 SDK 调用绕过 `agy_ask` / `agy_tool` / `agy_image` 黑名单；DSH 0.2.2 继续使用过滤后的 `toolSet` 路径。提示路由使用同一投影目录，并新增离线 DSH 0.3 native/PTC 集成探针。

## 0.6.160 (2026-12-12)

### English

- **Fix(acp): normalize the extra leading slash on Windows drive paths before tier-probe `session/resume` (PR #346, thanks @xiaobaifly7).** `session/list` can return a cwd such as `/D:/a/b`; passing that to Windows `session/resume` can make the drive colon look like an NTFS alternate data stream. The probe now removes exactly one leading slash only for `win32` paths matching `/^\/[A-Za-z]:[\\/]/`. UNC paths, drive-relative paths, POSIX paths, malformed forms, and all non-Windows input are unchanged; the temporary-directory fallback and `session/new` path are untouched.

### 中文

- **修复(acp)：Windows 盘符路径在 tier 探针 `session/resume` 前去掉多余前导斜杠（PR #346，感谢 @xiaobaifly7）。** `session/list` 可能返回 `/D:/a/b` 这样的 cwd；直接传给 Windows `session/resume` 时，盘符冒号可能被当作 NTFS 备用数据流。现在仅在 `win32` 且路径匹配 `/^\/[A-Za-z]:[\\/]/` 时去掉一个前导斜杠。UNC、驱动器相对路径、POSIX 路径、异常格式以及所有非 Windows 输入保持不变；临时目录回退与 `session/new` 路径不受影响。

## 0.6.159 (2026-12-12)

### English

- **Fix(media): honor `addDirs` in media/open confinement and add a media-link interception opt-out (issue #344).** Local image/video/audio links outside the session cwd previously opened the agy-link lightbox and then failed with HTTP 403, even when the directory was explicitly granted through `addDirs`; DSH's native sidebar could open the same file. `collectWorkspaceRoots()` now includes `config.addDirs` while retaining all realpath, sensitive-file and cross-origin guards. The new `enhanceMediaLinks` setting (default `true`, env `DSH_AGY_ENHANCE_MEDIA_LINKS`) lets users disable link interception and delegate clicks to DSH's native file/sidebar handlers.

### 中文

- **修复(media)：媒体/打开路由的目录白名单包含 `addDirs`，并新增媒体链接拦截开关（issue #344）。** 会话 cwd 之外的本地图片/视频/音频链接过去会打开 agy-link 灯箱后返回 HTTP 403，即使目录已通过 `addDirs` 显式授权；同一文件在 DSH 原生侧栏却能打开。现在 `collectWorkspaceRoots()` 包含 `config.addDirs`，同时保留 realpath、敏感文件与跨源防护。新增 `enhanceMediaLinks` 配置（默认 `true`，环境变量 `DSH_AGY_ENHANCE_MEDIA_LINKS`），关闭后不拦截本地媒体链接，交给 DSH 原生文件/侧栏处理。

## 0.6.158 (2026-12-11)

### English

- **Fix(MCP): keep tools discoverable across AGY versions and DSH modes (PR #336, thanks @ZhangjiaxinGZS and @hssqz).** AGY 1.5.26+ preloads mode entry points and compact core tools by default, within a 1,500-token budget and a 5,400-byte UTF-8 cap. The remaining tools stay discoverable through AGY's native lazy loading. Older and unknown versions retain the 18,000-token toolbox ceiling.
- **Fix(MCP): isolate tool catalogs across ACP sessions.** Per-session server keys and route-scoped change notifications keep sessions independent. The bridge bounds route history and applies the same waiter limit to routed and empty-route requests.
- **Fix(test): normalize Windows path separators in the upstream-refusal single-home guard.** The guard compared `path.join()` output against a forward-slash allowlist, so the canonical `src/common/upstream-refusal.ts` file was reported as an offender on Windows. Relative paths are now normalized before comparison.
- **Fix(test): retry Windows temporary-directory cleanup in the compaction resilience suite.** The fake agy child can briefly retain its working directory after the stream settles; cleanup now uses asynchronous `fs.promises.rm()` retries so pending close callbacks can run instead of blocking the event loop with `rmSync()`.

### 中文

- **修复(MCP)：在不同 AGY 版本和 DSH 模式下保持工具可发现（PR #336，感谢 @ZhangjiaxinGZS 与 @hssqz）。** AGY 1.5.26 及以上版本默认预加载模式入口和精简的核心工具，遵守 1,500 token 预算和 5,400 字节的 UTF-8 上限。其余工具仍可通过 AGY 原生延迟加载发现。旧版和未知版本继续使用 18,000 token 工具集上限。
- **修复(MCP)：隔离不同 ACP 会话的工具目录。** 每个会话使用独立的服务器键，工具变更按路由通知。桥接限制路由历史大小，并为有路由和空路由请求设置相同的等待上限。
- **修复(测试)：统一 upstream-refusal 单一定义守卫的 Windows 路径分隔符。** 守卫此前直接比较 `path.join()` 结果与正斜杠白名单，导致 Windows 上把规范的 `src/common/upstream-refusal.ts` 本身误报为违规；现在比较前先归一化相对路径。
- **修复(测试)：压缩韧性测试在 Windows 上异步重试临时目录清理。** fake agy 子进程在流结束后可能短暂占用工作目录；清理改用 `fs.promises.rm()` 异步重试，让待执行的关闭回调有机会运行，不再被 `rmSync()` 同步阻塞，避免偶发 `EPERM`。

## 0.6.157 (2026-12-11)

### English

- **Fix(keychain, macOS): quarantine legacy isolated `login.keychain-db` files when `macFileAuthOnly` is active (issue #333).** Enabling `macFileAuthOnly` previously skipped `purgeStaleIsolatedKeychain()`, leaving old isolated keychains behind so subsequent macOS `security` calls could still trigger `SecurityAgent` password prompts. `boot-hygiene.ts` now invokes `quarantineIsolatedKeychain()` for non-`systemHome` accounts on macOS when `macFileAuthOnly` is enabled, rejecting symlinks (`lstatSync` / `realpathSync`), preserving `antigravity-oauth-token`, keeping the two newest quarantine backups, and never invoking `security`.
- **Fix(warmup, models): align warmup billing-suspension handling and fix multi-entry placeholder name upgrades.** `describeWarmupError()` now reuses `looksLikeTosViolation()` so billing-disabled 403 responses are no longer misclassified as terminal `TOS_VIOLATION` bans, and `ModelCatalog.displaySources()` returns a reusable array instead of a single-pass iterator so multi-entry placeholder upgrades do not exhaust after the first entry.
- **Refactor(arch, gates): tighten layer/budget ratchets and decompose hot modules.** Added monotonic architecture, file/function budget, and test-hygiene ratchet gates (`check-architecture.mjs`, `check-budgets.mjs`, `check-hygiene.mjs`); unified upstream refusal detection in `src/common/upstream-refusal.ts` and HTTP single-flight deduplication in `src/common/in-flight.ts`; extracted pure catalog-merge logic into `src/domain/models/catalog-merge.ts` and pure helpers (`semaphore.ts`, `session-binding.ts`, `mirror-call-id.ts`, `media-types.ts`, `oauth-constants.ts`) into `src/common/`; decomposed `AttemptDeps`/`AttemptInput`/`QuotaRefreshDeps` into role interfaces and split large orchestrators (`refresh.ts`, `adapter.ts`, `services.ts`, `index.ts`, `service-helpers.ts`) plus >1200-line / `homedir()`-dependent test suites.

### 中文

- **修复(keychain / macOS)：启用 `macFileAuthOnly` 时隔离重命名遗留的 `login.keychain-db`（issue #333）。** 开启 `macFileAuthOnly` 后此前会直接跳过 `purgeStaleIsolatedKeychain()`，导致旧隔离账号目录残留的钥匙串文件仍可能触发 macOS `SecurityAgent` 密码弹窗。现在 `boot-hygiene.ts` 在 macOS 且启用 `macFileAuthOnly` 时对非 `systemHome` 账号执行 `quarantineIsolatedKeychain()`：校验路径不跟随符号链接（`lstatSync` / `realpathSync`）、保留 `antigravity-oauth-token` 磁盘凭据、只重命名为带时间戳的隔离备份（保留最近 2 份）且全程不调用 `security`。
- **修复(warmup / models)：对齐预热账单暂停判定并修复多条目模型占位名升级。** `describeWarmupError()` 改用共享的 `looksLikeTosViolation()`，不再把账单暂停误判为终态 `TOS_VIOLATION` 封禁；`ModelCatalog.displaySources()` 改返回可复用数组而非一次性迭代器，避免多条目占位名修复在首轮后失效。
- **重构(arch / gates)：收紧架构与体量门禁并拆解核心编排模块。** 引入只降不升的架构分层、文件/函数体量及测试卫生棘轮门禁；统一上游拒绝判定（`src/common/upstream-refusal.ts`）与池 HTTP 单飞去重（`src/common/in-flight.ts`）；抽离纯目录合并逻辑（`src/domain/models/catalog-merge.ts`）及 `common/` 纯工具；将 `AttemptDeps`/`AttemptInput`/`QuotaRefreshDeps` 拆分为角色接口，并拆解 `refresh.ts`、`adapter.ts`、`services.ts`、`index.ts`、`service-helpers.ts` 及超长 / 直连 `os.homedir()` 的测试集。

## 0.6.156 (2026-12-11)

### English

- **Fix(auth, quota, client): bind target account email to Google verification links, refresh stale `plt` URLs, and preserve full URLs.** Google's `VALIDATION_REQUIRED` challenge URL ends with an empty `&authuser`, causing multi-account browsers to route verification clicks to the primary Google account; `provider/failure.ts` also misclassified `agy`'s eligibility-flavored `VALIDATION_REQUIRED` stderr as `Err.ELIGIBILITY` and chopped long URLs at 300 chars; `refresh.ts` stopped updating `account.authError` once `VALIDATION_REQUIRED` was set while `AccountsPanel` preferred stale `authError` over `quotaUnavailable.actionUrl`; and the CLI-first `/usage` path did not pass `force` to lift `VALIDATION_REQUIRED` after recovery. Added shared `src/common/action-url.ts` (`extractHttpsActionUrlFromText`, `bindVerificationAccountHint`, `resolveAccountVerificationUrl`) to prioritize `validation_url`/`appeal_url`/`accounts.google.com` over `support.google.com`, bind empty `authuser` to `acc.email`, prefer fresh `quotaUnavailable.actionUrl` in `AccountsPanel`, add a one-click copy link button in `QuotaPanel`, sync fresh `plt` URLs into `account.authError`, lift `VALIDATION_REQUIRED` symmetrically on authoritative CLI `/usage` success, and preserve full verification/appeal URLs in `provider/failure.ts`.

### 中文

- **修复(auth / quota / client)：验证链接自动绑定目标账号邮箱、同步刷新过期 `plt` 挑战链接并保留完整 URL。** Google 下发的 `VALIDATION_REQUIRED` 链接末尾带有空 `&authuser`，导致多账号浏览器点开后默认跳转到主账号；`provider/failure.ts` 此前还会把 `agy` 带 `Eligibility check failed` 前缀的 `VALIDATION_REQUIRED` 报错误判为 `Err.ELIGIBILITY` 并按 300 字符截断 URL；`refresh.ts` 在首次标记 `VALIDATION_REQUIRED` 后不再更新 `account.authError`，而 `AccountsPanel` 又优先读取旧 `authError` 遮蔽了最新的 `quotaUnavailable.actionUrl`；同时 CLI-first `/usage` 路径验证恢复后未传 `force` 清标。新增共享模块 `src/common/action-url.ts`，统一优先提取 `validation_url`/`appeal_url`/`accounts.google.com`（不误抓 `support.google.com`），将空 `authuser` 自动绑定为 `acc.email`，卡片徽标改用最新的 `quotaUnavailable.actionUrl` 并在配额提示条增加「复制链接」按钮，配额同步时同步刷新 `account.authError` 中的 `plt` 链接，CLI 权威配额恢复对称清标，并在 `provider/failure.ts` 中调整判断顺序并保留完整链接。

## 0.6.155 (2026-12-10)

### English

- **Fix(client): restore the narrow Settings > Antigravity layout with container queries (issue #331, PR #332, thanks @Joey0609).** The account grid used viewport media queries, so a wide desktop window forced two columns inside DSH's narrower Settings pane, squeezing quota rows and card controls. The grid and compact quota-column rules now use the `.agy-console` container width; the Settings slot registers a stacked variant that stays single-column, while the plugin page and desktop modal retain their responsive two-column layout. Modal sizing remains viewport-based.

### 中文

- **修复(client)：用容器查询恢复「设置 > Antigravity」窄面板布局（issue #331、PR #332，感谢 @Joey0609）。** 账号网格过去使用视口媒体查询，宽屏桌面窗口会在 DSH 较窄的设置面板里强制两列，挤压配额行与卡片控件。现在网格和紧凑配额列规则改为按 `.agy-console` 容器宽度判断；设置槽位注册的 stacked 变体保持单列，插件页与桌面弹窗仍保留响应式两列。弹窗尺寸继续按视口控制。

## 0.6.154 (2026-12-10)

### English

- **Fix(models, acp): preserve readable model display names across ACP ingestion and self-heal poisoned `model-catalog.json` caches.** When an `agy` binary upgrade cleared the catalog cache and an ACP session opened before `agy models` completed, `ingestAcpModels()` stored raw slugs as labels and `stripEffortLabel()` clipped the effort word while leaving a trailing hyphen (`gemini-4-neon-`). That `this.current` entry was marked `source: 'discovered'`, so later `agy models` refreshes and quota-catalog merges could not overwrite the corrupted placeholder (`gemini-4-neon- !== gemini-4-neon`). ACP `availableModels` now propagates human-readable labels (`name`/`displayName`/`display_name`/`label`/`title`), `stripEffortLabel()` strips delimiter + effort cleanly without trailing `-`, `isPlaceholderModelName()` lets authoritative CLI, quota, and fallback names upgrade placeholders across `foldEfforts()`, `mergeCatalogWithQuotaModels()`, `getAllKnownModels()`, `refresh()`, and `ingestAcpModels()`, and `hydrateFromDisk()` self-heals existing poisoned disk caches on startup while keeping `discoveredAt = 0` on unresolved ACP catalogs so `agy models` still runs.

### 中文

- **修复(models / acp)：ACP 模型采集保留可读显示名，并在启动时自愈被污染的 `model-catalog.json` 缓存。** 当 `agy` 版本升级清空旧缓存、而后台 `agy models` 尚未返回时，若先触发 ACP 会话，`ingestAcpModels()` 会用原始 slug 充当显示名，且 `stripEffortLabel()` 只剥离档位词而残留尾随连字符（如 `gemini-4-neon-`）。由于该结果被标为 `source: 'discovered'`，后续 `agy models` 刷新和配额目录合并都无法覆盖这类坏名字（`gemini-4-neon- !== gemini-4-neon`）。现在 ACP `availableModels` 会透传可读显示名（`name`/`displayName`/`display_name`/`label`/`title`），`stripEffortLabel()` 连同分隔符一起干净剥离，`isPlaceholderModelName()` 让 `foldEfforts()`、`mergeCatalogWithQuotaModels()`、`getAllKnownModels()`、`refresh()` 与 `ingestAcpModels()` 在拿到真实名称时立即升级占位名；`hydrateFromDisk()` 会在冷启动时自动净化磁盘上的尾随 `-` 与占位名并原子回写，对仍含未解析占位名的 ACP 预填目录保留 `discoveredAt = 0` 以确保 `agy models` 仍可触发探测。

## 0.6.153 (2026-12-10)

### English

- **Fix(quota): a cached CLI `/usage` print can no longer raise a draining 5h/weekly window (issue #327, PR #328, thanks @elexstra).** agy can serve stored quota numbers when its background `retrieveUserQuotaSummary` refresh is cancelled at print-mode exit. The plugin re-parsed those older values and stamped them with a fresh `updatedAt`, overwriting newer, lower fractions in `pool.json`. The CLI quota path now applies `keepDrainedWindows()` before persisting: when the reset boundary is unchanged, the lower existing 5h `remainingFraction` / weekly `weeklyFraction` wins; a new window, a lower incoming value, or a family without a prior row is accepted normally. The freshness stamp is still updated. As with the existing weekly guard, a genuine mid-window recovery/upgrade remains hidden until the next reset.

### 中文

- **修复(quota)：缓存的 CLI `/usage` 输出不能再抬高正在消耗的 5h/周窗口（issue #327、PR #328，感谢 @elexstra）。** agy 在 print 模式退出、后台 `retrieveUserQuotaSummary` 刷新被取消时，可能返回已存储的旧配额数字。插件重新解析后盖上新的 `updatedAt`，于是用较高旧值覆盖 `pool.json` 中较低的新值。现在 CLI 配额路径在持久化前应用 `keepDrainedWindows()`：reset 边界不变时，保留较低的 5h `remainingFraction` / 周 `weeklyFraction`；新窗口、更低的传入值、或没有旧行的 family 正常接受。新鲜度时间戳仍会更新。与既有周窗口规则一致，真正的窗口内恢复/升级会等到下次 reset 才体现。

## 0.6.152 (2026-12-09)

### English

- **Fix(quota, plan): distinguish Google AI Plus / Pro Trial and prevent stale third-party quota from resurrecting downgraded accounts (PR #309, thanks @Ronnoc).** ACP tier metadata now maps `g1-plus-tier` to `plus` and `g1-pro-tier` with `Trial` to `pro-trial`; ACP-verified Plus/Pro Trial resist conservative quota re-inference. Authoritative CLI/REST cleanup removes stale `anthropic` rows only when the snapshot is complete and explicitly omits Claude, while legacy top-level buckets, empty groups, partial CLI output, and unrecognized taxonomies preserve last-known-good data. Explicit group member lists take precedence over generic `3p` bucket names. ACP tier probes are negative-cached only after a real failed attempt, and an explicit downgrade-handled edge prevents repeated ACP resume/close churn on weekly-only accounts.
- **Fix(client): preserve the full HTTPS verification URL in the account badge.** The URL extractor stopped at dots in hostnames/query strings and could truncate the actionable verification link. It now keeps the full URL and strips only trailing sentence punctuation.

### 中文

- **修复(quota / plan)：区分 Google AI Plus 与 Pro Trial，防止陈旧第三方配额把已降级账号重新判为付费（PR #309，感谢 @Ronnoc）。** ACP tier 元数据现在把 `g1-plus-tier` 映射为 `plus`，把带 `Trial` 的 `g1-pro-tier` 映射为 `pro-trial`；ACP 已验证的 Plus/Pro Trial 不再被保守配额推断覆盖。权威 CLI/REST 只有在快照完整且明确不含 Claude 时才清理陈旧 `anthropic` 行；旧版顶层 buckets、空分组、CLI 部分输出和未识别分类都保留 last-known-good。显式分组成员列表优先于通用 `3p` bucket 名称。ACP tier 探针只在真实失败后退避，显式降级边沿状态避免周配额账号反复 ACP resume/close。
- **修复(client)：账号徽章保留完整 HTTPS 验证 URL。** URL 提取器过去会在主机名/查询串中的点处截断，导致可操作的验证链接不完整；现在保留完整 URL，只移除句尾标点。

## 0.6.151 (2026-12-09)

### English

- **Fix(acp): enforce pool-local single-owner session resume and fail closed on unresolved handoff (PR #316, thanks @Ronnoc).** Two live `agy acp` processes could previously resume the same `conversationId` concurrently after a pool-key change or while an older process was still draining, corrupting the shared SQLite/proto trajectory (`expected tool step at index ..., got ...`). A per-session claim now serializes release → `openSession({ resumeId })` inside one pool, and same-process opens are serialized too. Cross-process handoff cancels and confirm-closes the prior holder; if close cannot be confirmed, an isolated peer is forcibly terminated and awaited until real OS exit, while a multi-session or non-exiting peer fails the turn with `Err.BUSY` instead of falling back to CLI. Late permission requests and pre-close approvals resolving after close begins now return `cancelled`, and failed-close sessions are quarantined against silent cached reopen. Startup turns also wait briefly for the MCP bridge readiness gate so they do not begin in an unscoped shared process. The guarantee is explicitly pool-local; independent DSH instances/external agy processes are not covered.

### 中文

- **修复(acp)：在 pool 内强制单 owner 会话恢复，交接无法确认时 fail-closed（PR #316，感谢 @Ronnoc）。** 此前 pool key 变化或旧进程仍在 draining 时，两个 `agy acp` 进程可能同时恢复同一个 `conversationId`，破坏共享 SQLite/proto trajectory（`expected tool step at index ..., got ...`）。现在每个 session 的 claim 在 pool 内串行化 release → `openSession({ resumeId })`，同进程 open 也串行化。跨进程交接会取消并确认关闭旧 holder；无法确认关闭时，单会话 peer 会被强制终止并等待真实 OS 退出，多会话或不退出 peer 则让回合以 `Err.BUSY` 失败，绝不回退 CLI。关闭期间新到达的权限请求，以及关闭前已发出、关闭后才完成的审批，都返回 `cancelled`；close 失败的会话会被隔离，禁止静默 cached reopen。启动回合还会短暂等待 MCP bridge readiness gate，避免先进入未绑定的共享进程。该保证明确限于单个 pool；不覆盖独立 DSH 实例或外部 agy 进程。

## 0.6.150 (2026-12-09)

### English

- **Fix(acp,mapper): incremental thought chunks no longer shatter reasoning text into ~20-character lines (issue #322).** ACP `agent_thought_chunk` frames are token-stream deltas, just like `agent_message_chunk`, but only text chunks were marked `fragment:true`. The mapper treated thinking as a cumulative snapshot, so `suffixDelta()` failed `startsWith(prev)` on every fragment and prepended a newline. Thought chunks are now marked as fragments, and the thinking mapper path accumulates them directly; unmarked thinking/subagent snapshots still use suffix semantics. Regression tests cover incremental thought fragments and cumulative thinking snapshots.

### 中文

- **修复(acp / mapper)：增量思考碎片不再被切成约 20 字符一行的碎行（issue #322）。** ACP `agent_thought_chunk` 与 `agent_message_chunk` 一样都是 token 流增量，但此前只有 text chunk 标记了 `fragment:true`。mapper 把 thinking 当作累计快照，于是每片都过不了 `suffixDelta()` 的 `startsWith(prev)`，被补上前导换行。现在 thought chunk 会标记为 fragment，thinking mapper 直接累积追加；未标记的 thinking/subagent 快照仍走原来的 suffix 语义。新增回归测试覆盖增量思考碎片与累计思考快照。

## 0.6.149 (2026-12-09)

### English

- **Fix(acp, plan): stable active Plan Mode is no longer masked by `pending:false`, and ACP fails closed if read-only mode cannot be applied (issue #319).** `resolveSessionPlanMode()` returned `state.pending` whenever it was a boolean, so the normal stable state `{ active:true, pending:false }` was reported as **not** planning. The host UI showed Plan Mode while the adapter fell back to the configured writable mode (often `skip`). The resolver now returns `pending || active`. Additionally, `applyAcpSessionConfig()` previously swallowed `session/set_mode` errors; if applying `plan` failed, the turn continued in an unknown/writable ACP mode. It now throws before `session/prompt`, explicitly refusing to run with write permissions.
- **Fix(usage): cumulative agy result-envelope usage is never emitted without a real per-call sample (issue #320).** `session/prompt` usage is cumulative across the whole agy conversation. When no transcript/step sample existed, `selectSpanUsage()` and `finalUsage()` still forwarded that envelope, so a single 48-step turn with a ~60K-token message surface reported ~1.75M total / ~1.7M pressure tokens (about 28× inflation). Both paths now accept only a per-call sample with a real token breakdown; otherwise they return no usage. This intentionally sacrifices a usage reading rather than corrupting context pressure, compaction decisions, cache-hit display, or provider-switch behavior.
- **Known limit, documented not changed:** when switching providers, DSH sends the full derived session history (including upstream-designed reasoning replay), and the target provider owns the `input + completion <= window` check and completion reserve. The plugin cannot truncate that history without breaking fidelity; it now reports agy usage honestly and records the boundary in `.spec/context-budget.md`.

### 中文

- **修复(acp / plan)：稳定激活的 Plan Mode 不再被 `pending:false` 掩盖，ACP 无法应用只读模式时 fail-closed（issue #319）。** `resolveSessionPlanMode()` 过去只要 `pending` 是布尔值就返回它，于是正常稳定状态 `{ active:true, pending:false }` 被误报为**不在**计划模式。宿主 UI 显示 Plan Mode，适配器却回退到配置的可写模式（通常是 `skip`）。现在解析器返回 `pending || active`。另外，`applyAcpSessionConfig()` 过去会吞掉 `session/set_mode` 错误；应用 `plan` 失败后仍以未知/可写 ACP 模式继续。现在它会在 `session/prompt` 前抛错，明确拒绝带写权限运行。
- **修复(usage)：没有真实单次调用样本时，不再上报 agy 的会话累计信封用量（issue #320）。** `session/prompt` 的 usage 是整个 agy 会话的累计值。此前即使没有 transcript/step 样本，`selectSpanUsage()` 与 `finalUsage()` 仍会转发该信封；于是一个 48 步、消息面约 6 万 token 的单轮曾上报约 175 万 total / 约 170 万 pressure tokens（虚高约 28 倍）。现在两条路径都只接受带真实 token breakdown 的单次调用样本，否则不上报 usage。这有意牺牲一次用量读数，而不是污染上下文压力、压缩决策、缓存命中显示或 provider 切换行为。
- **已知限制（记录未改）**：切换 provider 时 DSH 发送完整派生历史（含上游设计允许的 reasoning 回放），目标 provider 负责 `input + completion <= window` 检查与 completion 预留。插件不能在破坏历史保真度的情况下自行截断；现在只保证 agy 用量如实上报，并把边界记录在 `.spec/context-budget.md`。

## 0.6.148 (2026-12-08)

### English

- **Fix(acp): recover from transient `agent executor error` step-mismatch banners instead of ending the turn (PR #317, thanks @Ronnoc).** agy can close an ACP turn with `stopReason: end_turn` after emitting a standalone `⚠ agent executor error: expected [pending ]tool step at index <n>` banner, even though a subsequent `Continue` prompt resumes cleanly. The banner is now classified as a transient upstream failure and uses the existing bounded mid-turn recovery path (at most two retries), rather than surfacing raw banner prose as the final answer. The match requires the leading `⚠` glyph and the exact step-mismatch shape, so unprefixed prose and unrelated/fatal executor errors are not swallowed. `CORTEX_STEP_STATUS_CANCELED` inside such a banner is no longer mistaken for a caller abort; real signal/recording aborts still take precedence.

### 中文

- **修复(acp)：遇到瞬态 `agent executor error` 步骤不匹配横幅时恢复回合，而不是直接结束（PR #317，感谢 @Ronnoc）。** agy 可能先输出独立的 `⚠ agent executor error: expected [pending ]tool step at index <n>` 横幅，再以 `stopReason: end_turn` 关闭 ACP 回合，但随后发送 `Continue` 通常能正常恢复。现在这类横幅会被归类为瞬态上游故障，并走既有的有界回合中恢复路径（最多重试两次），不再把原始横幅文本当成最终回答。匹配要求带 `⚠` 前缀且严格符合步骤不匹配形态，因此没有前缀的散文和无关的致命 executor 错误不会被吞掉。横幅中的 `CORTEX_STEP_STATUS_CANCELED` 也不再被误判为调用方中止；真正的 signal/recording abort 仍优先。

## 0.6.147 (2026-12-08)

### English

- **Fix(quota): a model-less third-party quota error no longer cools down the healthy Google/Argon pool (issue #310, PR #312, thanks @dawangjiaowolaixunshan-dot).** When Antigravity rejects a request because the Claude/OpenAI third-party pool is exhausted and suggests switching to Gemini models, the error often omits a `model` field. Callers previously fell back to the active session family (`google` / `argon`), placing healthy Gemini accounts into cooldown and rotating the Google pointer even though Gemini was not the exhausted pool. A shared `isThirdPartyQuotaError()` predicate now routes these failures to the shared `anthropic` + `openai` bucket across `PoolAdmin.recordFailure`, `settleRunFailure`, `finalizeAttempt`, `createLiveQuotaController`, and `createPoolQuotaHooks`. Explicit model evidence still wins; the redirect only applies when no model family was extracted and the input family is `google`/`argon`.

### 中文

- **修复(quota)：不带模型字段的第三方配额错误不再冷却健康的 Google/Argon 池（issue #310、PR #312，感谢 @dawangjiaowolaixunshan-dot）。** 当 Antigravity 因 Claude/OpenAI 第三方池耗尽而拒绝请求、并建议切换到 Gemini 模型时，错误通常不带 `model` 字段。调用方过去会回退到当前会话 family（`google` / `argon`），把健康的 Gemini 账号放进冷却并轮换 Google 指针，尽管耗尽的并不是 Gemini 池。现在统一的 `isThirdPartyQuotaError()` 会把这类失败路由到共享的 `anthropic` + `openai` 桶，覆盖 `PoolAdmin.recordFailure`、`settleRunFailure`、`finalizeAttempt`、`createLiveQuotaController` 与 `createPoolQuotaHooks`。显式模型证据仍优先；只有在未提取到模型 family 且输入 family 为 `google`/`argon` 时才重定向。

## 0.6.146 (2026-12-08)

### English

- **Fix(host): an aborted turn no longer closes before its in-flight PTC dispatch emits its session event (issue #304, follow-up).** Stopping a turn while a bridged `run_code` was in flight made `withBridgeStep()` release the lease and return immediately, so DSH wrote `assistant/message`, `step/end` and `turn/end` while the aborting dispatch finished milliseconds later and appended `tool/ptc-dispatch` **after** the turn closed. Reopening that session then failed with `SessionFormatError: tool/ptc-dispatch is outside an open turn`, which also breaks DSH's built-in CoT translation for every later thinking block. `close()` now reports whether it released synchronously, and a released lease drains its serialized PTC queue (bounded, 3 s) before the span returns. A clean continuation handoff is exempt: it marks the superseded lease `handedOff` so the next step is never blocked behind the previous dispatch.

### 中文

- **修复(host)：中止的回合不再在在途 PTC 派发写出会话事件之前关闭（issue #304 追加）。** 在桥接 `run_code` 在途时按停止，`withBridgeStep()` 会立刻释放租约并返回，于是 DSH 先写 `assistant/message`、`step/end`、`turn/end`，几毫秒后中止中的派发才补写 `tool/ptc-dispatch`——落在回合关闭**之后**。该会话再次打开就会失败（`SessionFormatError: tool/ptc-dispatch is outside an open turn`），并连带让 DSH 内置的 CoT 翻译对之后每个思考块都失效。现在 `close()` 会报告是否同步释放，已释放的租约在 span 返回前排空该 agent 的串行 PTC 队列（有界，3 秒）。干净的续接接管不受影响：被接管的租约标记为 `handedOff`，下一步不会被上一步的派发阻塞。

## 0.6.145 (2026-12-08)

### English

- **Fix(host): an optional Cordis service that is not ready no longer crashes `apply(ctx)` (issue #304).** `resolveUserQuestionsService()` read `ctx.userQuestions` directly as a fallback, outside the `try/catch` that guarded `ctx.get()`. Under Cordis's ReflectService proxy that read **throws** (`cannot get property "userQuestions" without inject`) for any service not listed in `inject`, and because `@deepseek-ai/dsh-user-questions` initializes asynchronously the plugin died on startup for DSH 0.2.3-alpha.2 users. A shared `optionalService()` now performs both lookups defensively, and the same guard replaces the identical unguarded fallbacks for `goals`, `agents`, `sessions` (two sites) and `attachments`, which could crash `apply` the same way on a composition that omits them.
- **Fix(mcp-bridge): a successful PTC result that merely mentions `PTC_RUNTIME_CONFLICT` is no longer retried, and retries use a fresh `callId` (issue #304).** `isPtcConflictError()` matched the marker in the result *text* without requiring an error, so reading this repo's CHANGELOG or the issue that introduced the marker turned a successful `run_code` into a retry loop. It now inspects text/settled only when the result is an actual error (`err` present or `settled.isError === true`). Separately, every retry reused the caller's `callId`; DSH v4 records one `subCallId` per dispatch, so the repeats corrupted `session.v4.jsonl.zstd` with `SessionFormatError: PTC dispatch repeats subCallId` and locked the session. Each attempt after the first now allocates `agy-mcp-<uuid>`.

### 中文

- **修复(host)：未就绪的可选 Cordis 服务不再让 `apply(ctx)` 崩溃（issue #304）。** `resolveUserQuestionsService()` 在 `try/catch` 之外直接读取 `ctx.userQuestions` 作为兜底。在 Cordis 的 ReflectService 代理下，读取任何未在 `inject` 中声明的服务都会**抛异常**（`cannot get property "userQuestions" without inject`）；而 `@deepseek-ai/dsh-user-questions` 是异步初始化的，于是 DSH 0.2.3-alpha.2 用户一启动就加载失败。现在统一的 `optionalService()` 对两次查找都做了防护，并用同样的方式替换了 `goals`、`agents`、`sessions`（两处）与 `attachments` 的同形态未防护兜底——这些在缺少对应服务的组合下同样会让 `apply` 崩溃。
- **修复(mcp-bridge)：成功结果里只是「提到」`PTC_RUNTIME_CONFLICT` 不再触发重试，且重试使用新的 `callId`（issue #304）。** `isPtcConflictError()` 在结果**文本**里匹配到标记就返回真，不要求它是错误；于是读本仓库 CHANGELOG 或读引入该标记的 issue 都会把一次成功的 `run_code` 变成重试循环。现在只有在结果确实是错误（有 `err`，或 `settled.isError === true`）时才检查文本与 settled。另外，此前每次重试都复用调用方的 `callId`，而 DSH v4 每次派发记录一个 `subCallId`，重复写入会让 `session.v4.jsonl.zstd` 损坏（`SessionFormatError: PTC dispatch repeats subCallId`）并导致会话无法打开。现在首次之后的每次尝试都分配 `agy-mcp-<uuid>`。

## 0.6.144 (2026-12-08)

### English

- **Fix(acp, background): stop cancelled or expired `schedule` timers from hanging ACP turns in async hold.** Resolves a 4-hour false hold when a one-shot `schedule` timer was silently cancelled by `TimerCondition` (leaving a 0-byte `tasks/task-*.log`) or already fired/expired before `end_turn` under `backgroundWakeup: false`:
  - `classifyTranscriptRunningTask()` in `src/features/acp/bg-hold-fs.ts` now parses `Timer: ...` and `Cron: ...` `Task Description:` entries (`parseTimerDurationMs`, `parseScheduleTaskDescription`) and correlates them with `PLANNER_RESPONSE.tool_calls` schedule metadata (`DurationSeconds`, `TimerCondition`, `Prompt`), returning a 3-way `daemon | schedule | task` classification so `Cron:` entries in mixed steps always resolve as `daemon` and one-shot `schedule` entries never enter the unbounded `pendingTasks` set.
  - `reconcileTranscriptSchedule()`, `resolveScheduleByToken()`, `cancelMatchingSchedules()`, and `expirePendingSchedules()` link transcript-discovered `task-NNN` tokens onto live ACP `pendingSchedules` entries, enforce same-clock out-of-order protection, track `resolvedScheduleTokens` across `manage_task(kill)` and timer completion/cancellation, and prevent schedules that expired prior to `holdEntered` from bumping `lastCompletionSeq`.
  - `matchesTimerCondition()` in `src/features/background/schedule-parse.ts` now also matches `<sid>/task-N` conditions against bare `task-N` senders emitted by `tasks/*.log` polling and `brain-poll.ts`, while `refreshFromDisk()` processes transcript Pass 1 before disk message/task-log/expiration checks and runs Pass 2 `PLANNER_RESPONSE` causal sequencing last.
- **Docs(readme, showcase, specs): refresh bilingual READMEs, live privacy-masked UI screenshots, and reference docs.**
  - Added Star History chart, contributors wall, npm downloads badge, and `v0.6.143` / `agy 1.5.25` feature coverage across `README.md` and `docs/README.en.md`.
  - Refreshed privacy-masked UI screenshots from live pool/runtime state (removing the retired standalone Argon quota bucket) and synchronized `docs/CONFIGURATION.md`, `docs/ARCHITECTURE.md`, and `docs/SECURITY-NOTES.md`.

### 中文

- **修复(ACP / 后台任务)：阻止已被取消或已到期的 `schedule` 定时器将 ACP 回合永久卡在「回复中」。** 根治默认 `backgroundWakeup: false` 下一次性 `schedule` 定时器被 `TimerCondition` 静默取消（`.log` 永久为 0 字节）或回合结束前已到期时触发 4 小时误保持的问题：
  - `src/features/acp/bg-hold-fs.ts` 的 `classifyTranscriptRunningTask()` 现会解析 `Timer: ...` / `Cron: ...` 任务描述（`parseTimerDurationMs`、`parseScheduleTaskDescription`）并与 `PLANNER_RESPONSE.tool_calls` 调度元数据（`DurationSeconds`、`TimerCondition`、`Prompt`）关联，按 `daemon | schedule | task` 三态分类：混合步骤中的 `Cron:` 直接归入 `daemon`，一次性 `schedule` 绝不写入无截止时间的 `pendingTasks`。
  - 新增 `reconcileTranscriptSchedule()`、`resolveScheduleByToken()`、`cancelMatchingSchedules()` 与 `expirePendingSchedules()`，将 transcript 中出现的 `task-NNN` 精确回填到流式 `pendingSchedules` 槽位、保障同源时间戳防乱序、联动 `manage_task(kill)` 核销未绑定 token，并确保进入 `holdEntered` 前已过期的定时器不再递增 `lastCompletionSeq` 触发误保持或空续跑。
  - `src/features/background/schedule-parse.ts` 的 `matchesTimerCondition()` 现支持 `<sid>/task-N` 条件匹配 `tasks/*.log` 退出与 `brain-poll.ts` 传入的裸 `task-N` 发送者；`refreshFromDisk()` 重排为「transcript 第一趟 → 子代理/消息/任务日志/过期结算 → transcript 第二趟 `PLANNER_RESPONSE` 因果定序」。
- **文档(README / 截图 / 规格)：更新中英文 README、真实状态隐私打码 UI 截图与配置/架构/安全文档。**
  - 为 `README.md` 与 `docs/README.en.md` 补充 Star 趋势图、贡献者头像墙、npm 下载量徽章及 `v0.6.143` / `agy 1.5.25` 特性说明。
  - 基于真实运行态重新生成并打码 UI 截图（移除已退役的独立 Argon 配额条），并同步 `docs/CONFIGURATION.md`、`docs/ARCHITECTURE.md` 与 `docs/SECURITY-NOTES.md`。

## 0.6.143 (2026-12-07)

### English

- **Fix(mcp-ptc, slash-commands): restore DSH 0.2.3+ persistent PTC bridge and dynamic `/a*` provider resolution (issue #303, thanks @Gelateree).**
  - `buildPtcCallProgram()` in `src/host/mcp-ptc.ts` wraps bridged calls in an async IIFE (`await (async () => { ... })()`) using `inspect(...)` / `console.log(...)` instead of top-level `return`, preventing `scoped-repl` TypeScript stripping from failing with `Return statement is not allowed here`.
  - Extracted `/call` execution into `src/host/mcp-bridge-dispatch.ts`: serializes persistent PTC calls per agent via `runSerializedPtc()` without blocking on aborted waiters, refreshes live `step`/`execSignal` right before `svc.execute()`, and retries transient `PTC_RUNTIME_CONFLICT` failures (both thrown and settled) with bounded backoff, eliminating parallel `PTC_RUNTIME_CONFLICT` and stale `TypeError: tools.<name> is not a function` crashes.
  - `resolveAgentProvider()` in `src/host/agy-slash-commands.ts` checks live `agent.model.current()?.provider` and `agent.session.requestHeader()?.config?.provider` before falling back to static `agent.options?.provider`, so sessions started on a non-Antigravity default model and switched dynamically to Antigravity can invoke `/abrowser`, `/aplan`, `/agrill`, `/aboost`, `/aswarm`, `/ateamwork`, `/aschedule`, and `/acmd`.
- **Feat(ask-question, mcp-bridge, acp): bridge CLI `-p` `ask_question` and MCP `ask_user_question` directly to DSH `ctx.userQuestions` (PR #298, thanks @GUODnuli).**
  - Adds a `PostToolUse` hook server (`src/host/user-questions-bridge.ts`, `src/host/hooks-registry.ts`, `src/host/ask-bridge-mount.ts`, `--hook-ask-question` mode in `src/host/bridge.mjs`) that intercepts CLI `ask_question` calls with constant-time 256-bit bearer auth, excludes agy subagents, pauses idle watchdogs (`setInteractiveWait` in `src/provider/tool-watchdog.ts`, stretching the idle budget only while awaiting human input), and enriches `RunRecording` step events (`recordAnsweredQuestion`).
  - Routes MCP `ask_user_question` directly to `ctx.userQuestions.ask(...)` (stripping DSH 0.2.2+ timed-mode `timeout` parameter via `sanitizeAskUserSchema` while enforcing `noStep -> 403` and `mcpToolAllowlist`, and keeping `acp`-scoped interactive keepalive pulses via `step.agent.session.id` fallback + `bindInteractiveKeepalive`), while preserving issue #295's `lastToolsKey` suppression in `src/host/bridge.mjs`.
  - Excludes internal `dsh-agy-ask-*` entries from ecosystem pool sync (`src/features/ecosystem/sync.ts`), adds `askQuestionBridge` (default `true`) and `hooksConfigPath` config options, and hardens parsing of JSON-stringified `questions`/`options` and PTC `extractQuestionsFromRunCode()` wrappers (`src/host/dsh-ask.ts`, `src/provider/mirror/present.ts`, `src/client/toolview/card-model.ts`, `src/client/toolview/question-card.ts`).
- **Fix(stream, notices): emit valid `block-start`/`reasoning-delta`/`block-end` blocks on non-negative indices for pre-stream status notices (issue #301, thanks @Kyan52098).**
  - Replaces `index: -1` unstarted `reasoning-delta` notices in `src/provider/notices.ts`, `src/provider/session-selection.ts`, and `src/provider/attempt-outcome.ts` with `StatusNoticeBlock` on index `0` and seeds `EventMapper` (`initialBlockIdx` via `driveSpan`/`driveSpanBody` in `src/provider/span.ts` and `src/host/adapter.ts`), passing `@deepseek-ai/dsh-llm/invariant`. Also isolates the `#301` full-adapter regression test in `test/provider/pool-reset-wait.test.ts` via `RoutingChangeBus` so child process timers are never clamped under CI load.
- **Fix(mcp-bridge): compress projected tool names that exceed `agy`'s 64-character ceiling (issue #299).** `agy` enforces `^[a-zA-Z0-9_-]{1,64}$` on MCP tool names and silently drops anything longer — with the `mcp_dsh-tools-<port>_` prefix eating 20+ characters, longer nested MCP tool names vanished from the list. `projectBridgeTools()` now accepts the real label budget (`toolNameBudget(mcpServerKey(port))`), strips the redundant inner `mcp__` wrapper first, and truncates with a deterministic FNV-1a hash when needed while preserving `dshName` for `/call` and ACP approval matching.

### 中文

- **修复(MCP PTC / `/a*` 命令)：兼容 DSH 0.2.3+ 持久化 PTC 桥接并动态识别当前模型 Provider（issue #303，感谢 @Gelateree）。**
  - `src/host/mcp-ptc.ts` 的 `buildPtcCallProgram()` 改用异步 IIFE（`await (async () => { ... })()`）配合 `inspect(...)` / `console.log(...)` 输出结果，消除顶层 `return` 在 `scoped-repl` Stripping 阶段的 `Return statement is not allowed here` 报错。
  - 拆分 `src/host/mcp-bridge-dispatch.ts`：按 `agent` 串行化持久化 PTC `/call` 执行（`runSerializedPtc()`，且已中止等待方不阻塞后续排队），在 `svc.execute()` 前重绑实时 `step`/`execSignal`，并对短暂性 `PTC_RUNTIME_CONFLICT` 异常或错误结果做有限退避重试，根治并发冲突与 `TypeError: tools.<name> is not a function`。
  - `src/host/agy-slash-commands.ts` 新增 `resolveAgentProvider()`，依次读取 `agent.model.current()?.provider`、`agent.session.requestHeader()?.config?.provider` 与 `agent.options?.provider`，使默认非 Antigravity 会话切换为 Antigravity 模型后可正常使用 `/abrowser`、`/aplan`、`/agrill`、`/aboost`、`/aswarm`、`/ateamwork`、`/aschedule` 与 `/acmd`。
- **新增(交互提问桥接)：将 CLI `-p` `ask_question` 与 MCP `ask_user_question` 直接桥接到 DSH 交互提问弹窗（PR #298，感谢 @GUODnuli）。**
  - 新增 `PostToolUse` Hook 本地回环桥（`src/host/user-questions-bridge.ts`、`src/host/hooks-registry.ts`、`src/host/ask-bridge-mount.ts` 及 `src/host/bridge.mjs` 的 `--hook-ask-question` 模式），通过常量时间 256-bit Bearer 鉴权拦截根会话 `ask_question`、排除 agy 子代理、暂停空闲看门狗计时并回填 `RunRecording` 步骤卡片。
  - 将 MCP `ask_user_question` 直接转发至 `ctx.userQuestions.ask(...)`（剔除 DSH 0.2.2+ 定时模式的 `timeout` 参数，继续强制校验步骤绑定与 `mcpToolAllowlist`，并为 `acp` 模式兜底读取 `step.agent.session.id` 维持 `bindInteractiveKeepalive` 心跳），同时保留 #295 在 `src/host/bridge.mjs` 中的 `lastToolsKey` 防重复通知优化。
  - 多账号生态同步排除内部 `dsh-agy-ask-*` 条目（`src/features/ecosystem/sync.ts`），新增 `askQuestionBridge`（默认 `true`）与 `hooksConfigPath` 配置项，并加固字符串化 JSON 提问载荷与 PTC `extractQuestionsFromRunCode()` 的解析。
- **修复(流协议 / 状态提示)：前置状态提示改用非负合法块索引及完整块生命周期（issue #301，感谢 @Kyan52098）。** 在 `src/provider/notices.ts`、`session-selection.ts`、`attempt-outcome.ts`、`span.ts`、`event-mapper.ts` 与 `adapter.ts` 中引入 `StatusNoticeBlock`（块索引 `0`，完整发出 `block-start`/`reasoning-delta`/`block-end`），并将 `EventMapper` 初始块序号顺延至 `nextBlockIndex`，彻底通过 `@deepseek-ai/dsh-llm/invariant` 校验；同时在 `test/provider/pool-reset-wait.test.ts` 中改用 `RoutingChangeBus` 精准隔离定时器以修复 Linux CI 并发测试稳定性。
- **修复(MCP 桥接)：压缩超过 `agy` 64 字符上限的桥接工具名（issue #299）。** `projectBridgeTools()` 现接收真实名称预算 `toolNameBudget(mcpServerKey(port))`，优先剥离冗余 `mcp__` 前缀并在超长时附加确定性 FNV-1a 短哈希，同时保留原始 `dshName` 与 ACP 审批匹配。

## 0.6.141 (2026-12-07)

### English

- **Fix(acp, mcp-bridge, prompt): optimize multi-turn ACP prompt cache hit rate under `mcpBridge` (issue #295, thanks @Kanade-Tachibana2525).**
  - `AcpSessionPool.keyFor()` in `src/features/acp/pool.ts` now keys bridged non-aux session peers by explicit `|session:<sha256>` (preventing ambient `DSH_MCP_SESSION` leakage or cross-turn process splits when `DSH_MCP_ROUTE` rotates) paired with dynamic per-turn `bindProcessRoute` aliasing in `src/host/tool-change-hub.ts` and `src/host/mcp-bridge.ts`, keeping `no-step-binding` / `403` isolation outside active turns.
  - `src/host/bridge.mjs` suppresses redundant `notifications/tools/list_changed` emissions on `no-step-binding` windows and identical routed tool schemas.
  - `writeContextTransferFile()` uses deterministic `sha256` archive paths with `utimes` lease renewal, and `buildPromptPlan()` / `deliverSystemPrompt()` silently re-stage expired prefix archives via `refreshDelta` (including when snapshots change on the same turn) instead of discarding `sentSystemHash` / `sentSnapshotHashes` and re-injecting `System instructions:`.
  - `restoreAcpSession()` polls `session/load` replay in `100ms` steps up to `1500ms`; `AcpProcess.openSession()` prefills `sessionConfigs` from `models.currentModelId` via `prefillSessionConfigFromCurrentModel()`; `runAcpPrompt()` avoids unnecessary end-of-turn `transcript.jsonl` wait loops when `usage_update` already flushed; and `reportAcpCacheTurn()` logs `status=` / `model=` with Orchestrator seat-switch attribution.
- **Fix(acp, background): yield ACP async hold immediately when a human `next-step` steer arrives.** `holdAcpAsyncTurnIfNeeded()` in `src/features/acp/bg-hold.ts` checks `hasPendingHumanSteer` and subscribes via `subscribeHumanSteer` (`hasPendingHumanNextStep` / `subscribeHumanNextStep` in `src/host/service-helpers.ts`, filtering `agent/inbox/spliced` `next-step` human messages and excluding `agy-link` notices) to yield the turn immediately without calling `cancelSession`, so interactive steers no longer stall behind or kill running background tasks.
- **Fix(acp, background): stop `scheduleRelease` turns from waking early on delayed `Run schedule (completed)` ACP frames (issue #296, thanks @yuukakaridesu).** Threads `scheduleReleased` through `AcpPromptOutcome` / `BackgroundAttemptSettledInfo` into `BackgroundWakeWatcher.onAttemptSettled()`, skips attaching `acpWatch` when a `scheduleRelease` turn only owns `schedule` timers, removes the extra `2s` delay offset on `scheduleReleased` timers, and ignores managed `schedule` / `Run schedule` terminal `tool_call_update` frames in `src/features/background/acp-watch.ts`.
- **Fix(macos, keychain): prevent isolated macOS keychains from hanging on GUI `SecurityAgent` prompts (issue #292, thanks @shy113).** Runs non-interactive `security unlock-keychain -p ''` before `set-keychain-settings` in `purgeStaleIsolatedKeychain()` (`src/runtime/agy/keychain.ts`) and before `find-generic-password` in `restoreTokenFromMacKeychain()` (`src/host/boot-hygiene.ts`) and `getStoredToken()` (`src/features/quota/token.ts`) so locked or corrupt isolated keychains fail fast and self-heal.
- **Fix(mcp): drain in-flight stdio requests on EOF and enforce a 32 MiB HTTP response ceiling (PR #294, thanks @CaFeZn).** `src/host/bridge.mjs` stops only the parked `/tools/wait` watch when stdin closes and rejects HTTP responses exceeding `MAX_RESPONSE_BYTES` (`32 MiB`) cleanly.
- **Fix(mcp-bridge): `/call` survives a step disposed during body read or dispatch (issue #297).** PR #293 only waited when the route was already unbound at request start; a large `write` payload could give a sibling call time to dispose the `toolSet` while `readJsonBody` was still running, and a step could also die between validation and `svc.execute()`, surfacing as `422 Error: unknown tool "write"`. `/call` now re-resolves the step after the body and, when DSH raises `ToolNotFoundError` against a disposed set, waits once for a rebind and retries (that error precedes the tool body, so there is no duplicate side effect). `BridgeSteps.resolve()` also checks a disposed `toolSet` even when the host supplies a `toolStep`. Regression tests cover the slow-body window, the dispatch retry, and the dual-field disposal.

### 中文

- **修复(ACP / MCP 桥接 / 提示词)：优化 `mcpBridge` 模式下的多轮 ACP Prompt Cache 命中率（issue #295，感谢 @Kanade-Tachibana2525）。**
  - `AcpSessionPool.keyFor()`（`src/features/acp/pool.ts`）对非辅助会话改用显式 `|session:<sha256>` 进程键（避免环境 `DSH_MCP_SESSION` 污染或每轮 `DSH_MCP_ROUTE` 轮换导致跨轮拆进程），并配合 `src/host/tool-change-hub.ts` 与 `src/host/mcp-bridge.ts` 的 `bindProcessRoute` 每轮动态别名绑定，同时保留步间 `no-step-binding` / `403` 隔离。
  - `src/host/bridge.mjs` 抑制 `no-step-binding` 窗口及工具集合未变化时的无效 `notifications/tools/list_changed` 推送。
  - `writeContextTransferFile()` 采用确定性 `sha256` 归档路径并刷新 `utimes` 租约；`buildPromptPlan()` / `deliverSystemPrompt()` 在 `prefixFilesExpireAt` 过期后通过 `refreshDelta` 静默重建归档（含同轮快照变化场景），不再清空已确认哈希重注 `System instructions:`。
  - `restoreAcpSession()` 将 `session/load` 重放等待改为 `100ms` 步进、上限 `1500ms`；`AcpProcess.openSession()` 通过 `prefillSessionConfigFromCurrentModel()` 从 `models.currentModelId` 预填模型配置以跳过冗余 RPC；`runAcpPrompt()` 在 `usage_update` 已刷新后跳过多余轮询等待；`reportAcpCacheTurn()` 的 `[cache]` 日志补充 `status=`、`model=` 与 Orchestrator 切座归因。
- **修复(ACP / 后台任务)：ACP 异步等待期间感知人类 `next-step` 插话并立即让出回合。** `holdAcpAsyncTurnIfNeeded()`（`src/features/acp/bg-hold.ts`）结合 `hasPendingHumanNextStep` / `subscribeHumanNextStep`（`src/host/service-helpers.ts`，监听 `agent/inbox/spliced` `next-step` 人类消息并排除 `agy-link` 通知）在人类插话到达时立即结束当前异步等待且不调用 `cancelSession`，避免交互插话被卡住或误杀后台任务。
- **修复(ACP / 后台唤醒)：阻止 `scheduleRelease` 释放回合后被补发的 `Run schedule (completed)` 提前唤醒（issue #296，感谢 @yuukakaridesu）。** 将 `scheduleReleased` 透传至 `BackgroundWakeWatcher.onAttemptSettled()`：仅含 `schedule` 定时器的释放回合直接释放 `acpWatch` 并去掉 `2s` 额外延迟；存在其他后台任务时也在 `src/features/background/acp-watch.ts` 中忽略已被 `st.schedules` 接管的 `schedule` / `Run schedule` 终态尾包。
- **修复(macOS / 钥匙串)：避免隔离钥匙串卡死在 `SecurityAgent` 弹窗并恢复自愈（issue #292，感谢 @shy113）。** 在 `purgeStaleIsolatedKeychain()`（`src/runtime/agy/keychain.ts`）、`restoreTokenFromMacKeychain()`（`src/host/boot-hygiene.ts`）与 `getStoredToken()`（`src/features/quota/token.ts`）中先执行非交互式 `security unlock-keychain -p ''`，使损坏或带未知密码的隔离钥匙串快速失败并立即删除重建。
- **修复(MCP)：支持 stdio EOF 排空在途请求并限制单次 HTTP 响应体积上限为 32 MiB（PR #294，感谢 @CaFeZn）。** `src/host/bridge.mjs` 在标准输入关闭时仅中止长连接目录监听，确保已接收调用正常回写并拦截超过 `32 MiB` 的响应。
- **修复(MCP 桥接)：`/call` 在读取请求体或分发阶段遇到步骤被释放时可自动等待重绑并重试（issue #297）。** PR #293 仅覆盖请求开始时路由已解绑的场景；较大 `write` 请求体在 `readJsonBody` 期间，或参数校验与 `svc.execute()` 之间若同批调用提前释放了 `toolSet`，仍会返回 `422 Error: unknown tool "write"`。现已在读完请求体后重新解析步骤，且在 DSH 针对已释放集合抛出 `ToolNotFoundError` 时等待一次重绑并重试（报错发生在工具执行前，不会产生重复副作用）；同时 `BridgeSteps.resolve()` 在宿主提供 `toolStep` 时也会校验 `toolSet` 是否已释放，并补齐慢请求体窗口、分发重试与双字段释放回归测试。

## 0.6.140 (2026-12-07)

### English

- **Fix(acp, background): stop `IsDaemon` / cron tasks and log/file handoff mentions from hanging ACP turns forever.** Fixes two ACP async-hold and background-wakeup false positives:
  - `readTranscriptEntries()` in `bg-hold-fs.ts` now preserves `PLANNER_RESPONSE.tool_calls` metadata (unwrapping `transcript.jsonl`'s JSON-quoted `"CommandLine"` / `"IsDaemon"` / `"CronExpression"` / `"Prompt"` strings via `src/features/background/handoff-parse.ts`) and correlates `GENERIC / RUNNING` `Task Description:` entries against recorded daemon/cron/schedule-release commands so permanent daemons (`IsDaemon: true`) and recurring crons are marked in `daemonTasks` instead of trapping `AcpAsyncHoldTracker` in an infinite hold loop (while keeping `extractAttemptBackgroundSignals` detached daemon protection in `active-work.ts` intact).
  - Replaces the unanchored `BACKGROUND_HANDOFF_RE` check across `bg-hold-tracker.ts` and `schedule-parse.ts` with `parseBackgroundHandoff(output, conversationId)`, which only matches leading handoff envelopes (rejecting completed `Command exited with code ...`, `Duration:`, `Showing lines ...`, truncated outputs, and `Completed At:` summaries), restricts background-task tracking to command/workflow tools (`read_file` etc. can no longer register tasks), and verifies that `<convId>/task-N` belongs to the active conversation.

### 中文

- **修复(ACP / 后台任务)：阻止 `IsDaemon` / 定时任务及日志/文件内容中的伪后台字样导致 ACP 回合永久卡在「回复中 / 深度求索中」。** 根治两类 `ACP async hold` 与后台唤醒误触发：
  - `bg-hold-fs.ts` 的 `readTranscriptEntries()` 现会解析 `PLANNER_RESPONSE.tool_calls` 元数据（通过 `src/features/background/handoff-parse.ts` 解包 `transcript.jsonl` 中双引号转义的 `"CommandLine"` / `"IsDaemon"` / `"CronExpression"` / `"Prompt"`），并与 `GENERIC / RUNNING` 条目里的 `Task Description:` 关联匹配，将 `IsDaemon: true` 常驻守护进程与周期 Cron / 已释放定时任务准确归入 `daemonTasks` 而不按住回合（同时保持 `active-work.ts` 对常驻后台进程的空闲防驱逐保护）。
  - 在 `bg-hold-tracker.ts` 与 `schedule-parse.ts` 中用 `parseBackgroundHandoff(output, conversationId)` 替换未锚定的 `BACKGROUND_HANDOFF_RE` 正则，仅匹配输出头部真实交接信封（直接排除已结束的 `Command exited with code ...`、`Duration:`、`Showing lines ...`、截断摘要与 `Completed At:`），限定仅命令/工作流类工具可登记后台任务（`read_file` 等不再误触发），并校验 `<convId>/task-N` 归属于当前会话。

## 0.6.139 (2026-12-07)

### English

- **Feat(routing, keys, ui): 3-tier cost waterfall (`google_pool` / `pool_fallback` / `gemini_api_key`), multi-key Gemini API Key pool, unified mixed credential ordering (`credentialOrder`), and decoupled console UX.** Adds multi-key Gemini Developer API Key storage (`0o600` in `<stateDir>/gemini-api-keys.json`) with per-key alias, base URL, proxy isolation, cooldown tracking, and `gkey:<hash8>` ACP process tagging; routes free Google OAuth pools (`L1`) → AI Credits (`L2`) ↔ Gemini API Keys (`L3`) with zero silent downgrade for non-Gemini models on API Key slots; synchronizes live `RoutingChangeBus` wakeups across config/pool/key changes; merges account/key creation into a single 3-tab credential dialog (`Browser Login | Import Token | Gemini API Key`), aligns parallel OAuth + Gemini Key cards with mutual `manual_order` pin precedence, resolves overflow menu stacking (`z-index`) and `Escape`-key precedence inside `Modal`, and refines Samsung Galaxy Z Fold responsive layouts.
- **Feat(quota, credits, ecosystem): AI Credits (`useG1Credits` / `/agy credits`), Banked Quota Resets (`claimBankedQuotaReset` / `/agy reset-card`), ACP session fork/not-found recovery, and CLI/ecosystem parity.** Supports global and per-account AI Credits overage routing, banked reset card inspection/claiming with retry idempotency, live ACP session not-found recovery & fork integration, and full `/agy` CLI side-effect parity with HTTP routes.
- **Fix(image): preserve chunked `IMAGE_ERROR` lines across stream fragments and defer `onModelSuccess` until response/artifact validation (issue #288, PR #289, thanks @wutonga1990).** `runViaAdapter` reassembles fragmented `text-delta` lines before scanning for `IMAGE_ERROR`, and `ImageService` validates output artifacts before clearing `modelCooldowns` so rate-limited `ok: true` failures trigger cooldowns cleanly.
- **Fix(acp, background): keep ACP turns open while non-daemon background work is active and prevent duplicate wakeup races (issue #290, thanks @sanshao727-crypto).** Holds the DSH turn and pins the ACP process when `session/prompt` yields `end_turn` while non-daemon shell tasks, subagents, workflows, or swarm workers remain active (while preserving Issue #225 schedule-only quiet release), streams live `<SYSTEM_MESSAGE>` updates into the active recording, and prevents `[Background Task Wakeup · dsh-agy-link]` double-wakeups when native ACP completion already landed.
- **Feat(accounts, routing): cross-family active-account anchor following and account-wide pinning.** Secondary families without a dedicated pin (or after cooldown/invalidation) now follow the active healthy `google` anchor (`resolveGoogleAnchorAccountId`) before falling back to cross-account rotation; pinning `google` via `setActiveAccount` (`setActiveAccountInData`, or `/agy use <acc>` without a family argument) syncs all eligible healthy families on that account while keeping per-family pins and independent cooldown drift intact; `advanceAccount` converges rotated secondary families onto the healthy `google` anchor; and `AccountsPanel` hides unsupported family scopes cleanly.
- **Feat(btw): support multi-thread `/btw` side questions and modularize prompt/style layers.** Introduces `BtwThread` multi-thread side-question sessions and extracts prompt construction (`src/features/btw/prompt.ts`) and UI styles (`src/client/btw-styles.ts`) into dedicated modules.
- **Fix(acp, mapper): self-heal post-tool thinking-only empty turns and hold orphaned leading whitespace.** Detects and recovers ACP turns whose trailing post-tool span finishes after thinking plus whitespace-only text without a visible reply, and holds orphaned leading whitespace in `EventMapper`.
- **Fix(mcp-bridge): a parallel `/call` landing in the DSH 0.2.2 `toolSet.dispose()` window now waits for the next step instead of failing (issue #291).** `/tools` could admit a call and `/call` resolve no step tens of milliseconds later, because a faster sibling call had already triggered the span cut and `step/end` disposed the old `toolSet`; the bridge answered `403 tool unavailable for this session step` even though `preStep(N+1)` bound again immediately. `/call` now parks on the tool-change hub (bounded by `callRebindWaitMs`, default 1.5 s, aborted when the client disconnects) and re-resolves once before answering, and the wait helper lives in `tool-change-hub.ts` so `mcp-bridge.ts` stays under its file budget. Regression tests cover both the transient window (call completes) and a permanently unbound route (still 403, after the bounded wait).
- **Fix(security, reliability): full-codebase hardening and docs/spec deduplication.** Propagates `geminiKeys` and `routeTier` in ACP live quota failover and `runAgyOnce`, prevents initial-save `mtime` resurrection of disabled Gemini keys, redacts proxy credentials and key errors in diagnostics and HTTP snapshots, repairs `API_KEY_INVALID` and L2/L3 cooldown classification, removes unused legacy `GeminiApiKeyPanel`, and deduplicates `docs/` vs `.spec/`.
- **Fix(client): symmetrical console layout, anti-clipping card borders, and decluttered account cards.** Adds desktop `scrollbar-gutter: stable both-edges`, replaces outer primary focus shadows with inset rings plus `overflow-clip-margin` / `box-sizing: border-box` so right-column card borders are never clipped, wraps sticky console tabs in an opaque panel backdrop, aligns toolbar buttons/spinners and fixed-width tabular quota countdown columns, removes React `border`/`borderColor` shorthand conflicts, and keeps account cards scannable (retaining the solid active border, per-family active controls, collapsed cooling warnings, and failed warmup error banners while removing redundant `Active:`/`Next:` header pills, dashed purple candidate borders, collapsed active/next suffixes, and permanent non-error warmup banners, and shortening `Unactivated` quota status with full tooltip text via `quota.unactivatedTitle`).
- **Fix(quota, plan-tier): stop Pro/Ultra accounts from oscillating to Free on idle full 5h buckets.** Stops `hasFiveHourBucket()` from treating authoritative `groups[]` 100% 5h windows as unmetered free placeholders (still stripping the #143 epoch-0 `1970-01-01` sentinel), anchors snapshot-only placeholder checks to `updatedAt` so static data cannot drift over wall-clock time, guards ACP-verified and paid tiers in `resolvePlanTierMutation()` against unconfirmed `'free'` downgrades unless `allowDowngrade` / `no_summary_access` applies, and triggers immediate ACP re-verification in `refreshAccountQuotaPipeline()` when an account previously marked `'free'` reports paid 5h buckets.

### 中文

- **新增(路由 / 密钥池 / 控制台 UI)：三级成本瀑布流路由（`google_pool` / `pool_fallback` / `gemini_api_key`）、多 Gemini API Key 池、混合凭据统一排序（`credentialOrder`）与控制台交互重构。** 新增多密钥存储（`0o600` 落盘于 `<stateDir>/gemini-api-keys.json`），支持独立别名、Base URL、代理隔离、冷却退避与 `gkey:<hash8>` ACP 进程隔离标签；打通免费池（L1）→ AI Credits（L2）↔ Gemini API Key（L3）无静默降级调度（非 Gemini 模型自动跳过 Key 槽位）；通过 `RoutingChangeBus` 实时唤醒排队等待；将“添加谷歌账号”和“添加密钥”合并为单入口三标签表单（浏览器登录 | 导入 Token | Gemini API Key），支持 OAuth 与 Key 卡片混排及 `manual_order` 互斥置顶抢占，修复浮层菜单层级遮挡与 `Escape` 键先关闭菜单再关弹窗的优先级，并完善三星 Z Fold 折叠屏三段式响应式布局。
- **新增(配额 / AI Credits / 生态同步)：AI Credits 超额路由（`useG1Credits` / `/agy credits`）、储备重置卡兑换（`claimBankedQuotaReset` / `/agy reset-card`）、ACP 会话分支与失效恢复，以及 `/agy` 命令与 HTTP 路由副作用对齐。** 支持全局与单账号 Credits 开关、储备重置卡检查与幂等兑换、ACP `session not found` 自愈重建与 `/agy fork` 联动。
- **修复(生图)：合并分片流式 `IMAGE_ERROR` 文本并延后 `onModelSuccess` 至响应与产物校验之后（issue #288、PR #289，感谢 @wutonga1990）。** `runViaAdapter` 先重组分片文本行再解析 `IMAGE_ERROR`，`ImageService` 在响应文本与魔数/产物校验通过后才清除模型冷却，避免 `ok: true` 携带 429 报错时误清冷却。
- **修复(ACP / 后台任务)：非定时后台任务/子代理仍活跃时保持回合不提前结束，并消除重复唤醒竞态（issue #290，感谢 @sanshao727-crypto）。** 当 `session/prompt` 在非守护进程命令行任务、活跃子代理、`run_workflow` 或 `swarm` 运行期间提前返回 `end_turn` 时保持回合与进程存活并流式转发原生 `<SYSTEM_MESSAGE>`（同时保留 #225 纯定时静默释放语义）；原生完成已投递时取消 `[Background Task Wakeup · dsh-agy-link]` 兜底二次唤醒。
- **新增(账号调度 / 路由)：跨模型族锚点跟随与账号级全局「设为当前」。** 未单独钉选或冷却失效的次级模型族优先跟随当前健康的 `google` 锚点账号（`resolveGoogleAnchorAccountId`）再跨号轮换；在 `google` 上执行 `setActiveAccount`（`setActiveAccountInData` 或不带族参数的 `/agy use <acc>`）同步钉选该账号下全部可用模型族，同时保留按族单独钉选与各自冷却独立漂移；`advanceAccount` 轮换次级族时优先收敛至健康 `google` 锚点，控制台卡片同步按实际支持的模型族过滤展示范围。
- **新增(旁白 /btw)：支持多线程 `/btw` 旁白追问并拆分提示词与样式模块。** 新增 `BtwThread` 多线程旁白会话模型，并将提示词组装（`src/features/btw/prompt.ts`）与卡片样式（`src/client/btw-styles.ts`）拆分为独立模块。
- **修复(ACP / 事件映射)：自愈工具调用后仅思考空输出回合，并暂存孤立前导空白。** 对工具执行后只剩思考与纯空白而无可见正文的回合执行自愈收敛，`EventMapper` 暂存孤立前导空白避免输出截断。
- **修复(mcp-bridge)：落在 DSH 0.2.2 `toolSet.dispose()` 窗口的并发 `/call` 等待下一步绑定而非直接报错（issue #291）。** 更快的兄弟调用触发步骤切换与 `step/end` 释放旧 `toolSet` 后，刚通过 `/tools` 的并发 `/call` 可能在数毫秒后因未找到步骤返回 `403 tool unavailable for this session step`；现在 `/call` 会在工具变更枢纽上有界等待下一次绑定（`callRebindWaitMs` 默认 1.5s，随客户端断连取消）并重解析一次，等待助手拆分至 `tool-change-hub.ts` 以满足模块体积预算，测试同时覆盖瞬时切窗放行与永久未绑定仍返回 403。
- **修复(安全与稳定性)：全仓深度体检加固与文档精简去重。** 修复 `runAgyOnce` 与 ACP 实时切号中的 API Key/层级透传、首次落盘 `mtime` 复活已禁用 Key、代理凭据与 Key 错误在 `/agy doctor` 与 HTTP 响应中的脱敏、`API_KEY_INVALID` 分类与 L2/L3 冷却双倍惩罚，清理死代码 `GeminiApiKeyPanel`，并精简去重 `docs/` 与 `.spec/`。
- **修复(客户端 UI)：控制台左右对称与防裁边、以及账号卡片精简降噪。** 桌面端改用 `scrollbar-gutter: stable both-edges` 与内发光选中环 + `overflow-clip-margin`/`box-sizing: border-box` 消除右列卡片边框裁切；吸顶标签栏包裹不透明背景避免滚动透出；统一工具栏按钮/加载圈高度与 2 列卡片定宽等宽配额倒计时；清理 React `border`/`borderColor` 混用告警；移除卡片头部“当前/候选”胶囊、紫色虚线候选边框、折叠行活跃/候选后缀及非失败类永久预热横幅（保留选中蓝框、族内「当前使用/设为当前」、折叠冷却警告与预热失败红框提示），并将配额“未激活”精简展示且在悬浮提示中保留完整说明。
- **修复(配额 / 订阅档位)：修复 Pro/Ultra 账号在 5 小时额度满血闲置时反复跳变为 Free 的问题。** `hasFiveHourBucket()` 不再把权威 `groups[]` 中满额闲置的 5h 桶误判为免费占位符（保留 #143 对 `1970-01-01` 哨兵的剥离）；纯快照占位判断改为锚定 `updatedAt` 消除随墙钟漂移；`resolvePlanTierMutation()` 保护已通过 ACP 验证及付费档位不被无权威依据的 `'free'` 推断降级（仅在显式 `allowDowngrade` 或 `no_summary_access` 时降级）；刷新管线在曾被标为 `'free'` 的账号出现付费 5h 桶时立即触发 ACP 校验自愈。

## 0.6.138 (2026-12-05)

### English

- **Fix(provider): detect DSH compaction that does not shrink the message list (issue #286).** `isCompacted` only fired when the message count dropped ≥20% (or ≤4 messages), so a session whose DSH surface was pruned in place — `compaction-tool-result-pruner` running 146 times with `messages.length` unchanged — kept resuming agy's 400–500K conversation across turns, while every small compaction (1–19 of 250 nodes) also fell under the 20% line. Two shape-independent watermarks join the count check: `lastCompactionKey` is the identity (`id:length`) of the newest `<compacted-summary>` / `compact-checkpoint` message, so a *replaced* summary is detected even when almost nothing was removed, and `lastSurfaceChars` is the total text length of the history, so an in-place prune is detected without any count change. The surface branch requires a ≥4 000-character baseline, an absolute drop ≥400 characters and a relative drop >8%, which keeps the issue #273 invariant intact (a 12-message fixture losing one 2-character message is not a compaction). Both watermarks are written by all three binding writers through `bindingWatermarks()`, so detection arms on the first successful turn. Legacy bindings carry neither watermark and are adopted rather than reset, so upgrading does not restart every session.
- **Known limit, documented not fixed:** within one live `RunRecording` (PR #277/issue #282 territory) the plugin reports agy's real transcript usage (400–530K), and DSH's `compaction-basic` keeps compacting its own ~150K surface between mirrored `agy_tool` steps until agy reaches its own ~500K internal compaction. That is DSH deciding local compaction from the upstream-reported prompt size; the plugin cannot reset a running agy conversation without destroying the live turn. The cross-turn loop is gone; the in-turn thrash needs a DSH-side decision and is recorded in `.spec/context-budget.md`.

### 中文

- **修复(provider)：识别不缩短消息列表的 DSH 压缩（issue #286）。** `isCompacted` 只在消息数跌破 20%（或 ≤4 条）时触发，于是 DSH 表面被原地裁剪的会话（`compaction-tool-result-pruner` 触发 146 次而 `messages.length` 不变）会跨回合继续续用 agy 那 40–50 万 token 的会话；而只压缩 1–19 条（共 250 条）的小压缩同样落在 20% 线下。现在在条数判断之外增加两个与形状无关的水位：`lastCompactionKey` 记录最新 `<compacted-summary>` / `compact-checkpoint` 消息的身份（`id:长度`），摘要被**替换**时即使几乎没删内容也能识别；`lastSurfaceChars` 记录历史文本总长度，原地裁剪无需条数变化即可识别。表面分支要求基线 ≥4000 字符、绝对减少 ≥400 字符、相对下降 >8%，从而不破坏 issue #273 的不变式（12 条消息掉一条 2 字符消息不算压缩）。两个水位由三个绑定写入点经 `bindingWatermarks()` 统一落盘，首次成功回合即武装。旧绑定没有这两个水位，会被**沿用而不是重置**，升级不会重启每个会话。
- **已知限制（记录未修）**：在一次存活的 `RunRecording` 内（PR #277 / issue #282 的同一区域），插件上报的是 agy 真实 transcript usage（40–53 万），DSH 的 `compaction-basic` 会在每个 `agy_tool` 镜像步之间反复压缩它自己约 15 万的表面，直到 agy 自己到 ~50 万内部压缩才停。这是 DSH 用上游上报的 prompt 大小决定本地压缩；插件无法在不破坏活动回合的前提下重置运行中的 agy 会话。跨回合循环已消除；回合内抖动需要 DSH 侧决定，已记录于 `.spec/context-budget.md`。

## 0.6.137 (2026-12-05)

### English

- **Fix(warmup,quota): stop probing retired GPT-OSS from mirrored 3P quota buckets (PR #284, thanks @Ronnoc).** Upstream retired `gpt-oss-120b-medium`, and the third-party quota group now enumerates only Claude models, but warmup still probed the retired model on Pro/Ultra and legacy accounts through three compounding issues. Both `usageGroupsToFamilies` and `ingestSummaryGroups` unconditionally mapped any 3P group onto `['anthropic', 'openai']`; `planWarmupTargets` iterated `account.quotas` keys without checking the account's discovered catalog or whether `openai` merely mirrored the shared 3P `anthropic` bucket; and `account-state.ts` still reported `openai` windows as unactivated and kept flagging accounts `failed` from historical `openai:parked` entries. Third-party family resolution now honours explicit `Models within this group: ...` member lists, warmup accepts per-account `catalogModels` and prefers live catalog models over retired `warmupModels` entries, stale persisted `quotas.openai` is cleared on authoritative refreshes, and unactivated/`failed` derivation skips families that are no longer active. Regression coverage added in `test/features/warmup/warmup-retired-gpt-oss.test.ts`, `test/host/agy-usage.test.ts`, and `test/domain/domain-quota.test.ts`.

### 中文

- **修复(warmup/quota)：不再从镜像的 3P 配额桶探测退役的 GPT-OSS（PR #284，感谢 @Ronnoc）。** 上游退役了 `gpt-oss-120b-medium`，第三方配额组现在只列出 Claude 模型，但 warmup 仍在 Pro/Ultra 与 legacy 账号上探测退役模型，由三个叠加问题造成：`usageGroupsToFamilies` 与 `ingestSummaryGroups` 无条件把任何 3P 组映射到 `['anthropic', 'openai']`；`planWarmupTargets` 遍历 `account.quotas` 键时不检查账号已发现的 catalog，也不检查 `openai` 是否只是镜像了共享 3P `anthropic` 桶；`account-state.ts` 仍把 `openai` 窗口读作未激活，并继续从历史 `openai:parked` 条目把账号标记为 `failed`。现在第三方 family 解析尊重显式的 `Models within this group: ...` 成员列表，warmup 接受按账号的 `catalogModels` 并优先使用实时 catalog 模型而非退役的 `warmupModels` 条目，权威刷新时清除陈旧的持久化 `quotas.openai`，未激活/`failed` 推导跳过已不活跃的 family。新增回归覆盖于 `test/features/warmup/warmup-retired-gpt-oss.test.ts`、`test/host/agy-usage.test.ts`、`test/domain/domain-quota.test.ts`。

## 0.6.136 (2026-12-05)

### English

- **Fix(mcp-bridge): a clean continuation handoff no longer kills a bridged call that is still running (issue #282).** `bind()` aborted the superseded step's `stop` controller, and that controller also drives every in-flight `/call`'s execution signal (`AbortSignal.any([controller.signal, step.signal])`). So a bridged MCP tool that started during the held `agy_tool` replay window and took longer than DSH's replay got aborted mid-flight, even though neither the user turn nor the HTTP client went away. The old step is still superseded for *new* requests by `active.set(token, step)`; its execution signal is now aborted only when the admitted tool set actually narrowed, and the handed-off lease releases with `keepStepAlive` (turn abort still revokes it through `assembly.signal`). Covered by an end-to-end test that starts a `/call`, performs the handoff while it is in flight, and asserts the call completes.
- **Fix(mcp-bridge): DSH 0.2.2 step handoffs no longer revoke the held route, and a disposed `ResolvedToolSet` reads as transient `no-step-binding` (issue #282).** 0.2.2 hands a **fresh** `ResolvedToolSet` on every `preStep`, so comparing objects revoked the held route on every continuation step; `capture()` now snapshots the admitted tool names (sorted) while the set is open and compares those, for both 0.2.2 `toolSet` and 0.2.3 `toolStep`. Separately, 0.2.2 disposes the step's set at `step/end`, tens of milliseconds before the next `preStep`; `resolve()` used to return that disposed step, so `/tools` served a `run_code`-only list **without** `reason: "no-step-binding"`, `bridge.mjs` skipped `/tools/wait`, and the call failed with `unknown tool`. `resolve()` now reports such a step as unbound, so the client parks on `/tools/wait` until the next step binds.

### 中文

- **修复(mcp-bridge)：干净的续接接管不再掐断仍在执行的桥接调用（issue #282）。** `bind()` 会 abort 被取代步骤的 `stop`，而该控制器同时驱动所有在途 `/call` 的执行信号（`AbortSignal.any([controller.signal, step.signal])`）。于是一个在 `agy_tool` 回放持有窗口里发起、耗时超过 DSH 回放时间的 MCP 工具会被中途 abort——尽管用户回合和 HTTP 客户端都没有取消。现在旧 step 对新请求仍会被 `active.set(token, step)` 取代；只有准入工具集真正收窄时才 abort 它的执行信号，被交接的租约以 `keepStepAlive` 释放（回合 abort 仍通过 `assembly.signal` 立即吊销）。新增端到端测试：发起 `/call` → 在途时执行接管 → 断言调用正常完成。
- **修复(mcp-bridge)：DSH 0.2.2 的步骤接管不再吊销持有中的路由，被 dispose 的 `ResolvedToolSet` 读作瞬态 `no-step-binding`（issue #282）。** 0.2.2 每个 `preStep` 都传**新的** `ResolvedToolSet`，按对象比较会让每个续接步骤都吊销租约；`capture()` 现在在集合仍打开时快照准入工具名（排序后）并按名字比较，同时覆盖 0.2.2 `toolSet` 与 0.2.3 `toolStep`。另外，0.2.2 在 `step/end` 就 dispose 步骤的集合，比下一个 `preStep` 早几十毫秒；`resolve()` 过去仍返回那个已 dispose 的步骤，`/tools` 于是给出只有 `run_code` 的列表却**不带** `reason: "no-step-binding"`，`bridge.mjs` 跳过 `/tools/wait`，调用以 `unknown tool` 失败。现在 `resolve()` 把这种步骤视为未绑定，客户端会在 `/tools/wait` 上等到下一步绑定。

## 0.6.135 (2026-12-05)

### English

- **Fix(client, quota): a retired Argon book no longer renders a phantom quota row (reported 2026-12-04).** A Free-tier card showed "Argon · — · 冷却中" forever because a leftover `cooldowns.argon` entry (from a role model the account can never serve) was treated as proof of the family. The card and `accountKnownFamilies()` now require real Argon evidence (its own quota bucket or an explicit Argon model group), and a quota refresh releases an orphaned Argon cooldown when the account provably has no Argon access (CLI and REST paths).
- **Feat(mcp): guard an over-budget toolbox before `agy` drops the host's own tools (issue #271 item 1).** After the existing schema-trimming stages, the bridge now prunes the largest non-core tools, degrades to the essential set, and fails closed with a structured `AGY_MCP_BUDGET_EXCEEDED` (HTTP 503) instead of letting `agy`'s 20k ceiling silently drop `run_code` / `read` / `pwsh`. The estimator matches `ceil(utf8Bytes / 3)`; every stage is logged.
- **Fix(mcp): a PTC step's `run_code`-only schema list is expanded back to its admitted tools (issue #271 item 2).** `/tools`, `/call` admission and the deferred-tool args see the real toolbox, filtered strictly to `step.toolSet.view(agent)` so `run_code` never becomes a licence to call an undeclared tool; PTC targets are wrapped into a `run_code` program.
- **Fix(acp): bounded `|scope:` peers are evicted at `max(4, maxProcesses)` instead of growing to `maxProcesses * 4` (issue #271 item 3).** Least-recently-used idle, unretained peers are reclaimed; busy peers, peers with live worker children and protected sessions are never touched, and the idle TTL follows `agyIdleKillMs`.
- **Feat(process): reap settled/idle CLI `agy` children and decouple `--print-timeout` from `longToolIdleMinutes` (issue #270).** A shared unref'd sweep reclaims a child only after a request has finished and stayed silent for 5 s (or after `agyIdleKillMs`), never inside the attempt's `finally`; `printTimeout` (default `4h`, the historical effective value) now owns the CLI budget while `longToolIdleMinutes` governs only the tool-step watchdog.
- **Feat(config): opt-in `cloudCodeUrl` for model traffic (issue #265).** Sets `CLOUD_CODE_URL` for agy model spawns (including one-shots), composes with proxies, never deletes an inherited value, leaves quota probes on the default upstream, and shows the effective endpoint in `/agy doctor` with credentials redacted.
- **Feat(acp): `mcpConfigScope: acp` + `mcpUseHostToolPolicy` (PR #267, thanks @CaFeZn).** The step-bound stdio bridge can be passed directly to each ACP session (no on-disk registry), and an opt-in policy lets the live DSH step authorize its five native subagent tools while DSH's executor remains the authority. The trust boundary is documented in `docs/SECURITY-NOTES.md`; defaults stay `global` / `false`.

### 中文

- **修复(客户端 / 配额)：退役的 Argon 配额簿不再渲染幽灵行（2026-12-04 反馈）。** Free 账号卡长期显示「Argon · — · 冷却中」：历史 `cooldowns.argon`（来自账号永远无权使用的角色模型）被当成了 family 存在的证据。现在账号卡与 `accountKnownFamilies()` 只认真实 Argon 证据（独立配额桶或明确的 Argon 模型组）；配额刷新在确认账号无 Argon 权限时释放孤儿冷却（CLI 与 REST 两条路径）。
- **新增(mcp)：工具集超预算时先保护宿主核心工具，再降级，最后结构化失败（issue #271 第 1 项）。** 现有 schema 裁剪之后，桥接会先按体积裁剪非核心工具、再降级到 essential 集，仍超预算则返回 `AGY_MCP_BUDGET_EXCEEDED`（HTTP 503），不再让 agy 的 20k 上限静默丢掉 `run_code` / `read` / `pwsh`。估算器与 `ceil(utf8Bytes / 3)` 对齐，每个阶段都有日志。
- **修复(mcp)：PTC 步骤折叠成 `run_code` 的 schema 列表会展开回真实工具（issue #271 第 2 项）。** `/tools`、`/call` 准入与延迟工具参数都能看到真实工具箱，并严格按 `step.toolSet.view(agent)` 过滤，`run_code` 不会变成调用未声明工具的通行证；PTC 目标调用会包进 `run_code` 程序。
- **修复(acp)：`|scope:` 对等进程上限改为 `max(4, maxProcesses)`，不再膨胀到 `maxProcesses * 4`（issue #271 第 3 项）。** 按 LRU 回收空闲且未保留的 peer；忙碌、有活跃子进程、受保护会话永不被驱逐；空闲 TTL 跟随 `agyIdleKillMs`。
- **新增(进程)：回收已结束/空闲的 CLI `agy` 子进程，并把 `--print-timeout` 与 `longToolIdleMinutes` 解耦（issue #270）。** 共享的 unref 扫描只在请求结束且静默 5 秒后（或超过 `agyIdleKillMs`）回收，绝不在 attempt 的 `finally` 里立即杀；`printTimeout`（默认 `4h`，即历史生效值）负责 CLI 预算，`longToolIdleMinutes` 只治理工具步骤看门狗。
- **新增(config)：模型流量可选 `cloudCodeUrl`（issue #265）。** 为 agy 模型进程（含一次性调用）设置 `CLOUD_CODE_URL`，可与代理叠加，空值不删除已继承的值，配额探测保持默认上游，`/agy doctor` 显示生效端点并脱敏凭据。
- **新增(acp)：`mcpConfigScope: acp` + `mcpUseHostToolPolicy`（PR #267，感谢 @CaFeZn）。** 步骤绑定的 stdio 桥可直接传给每个 ACP 会话（不写磁盘注册表）；可选策略让存活的 DSH step 授权其 5 个原生子代理工具，DSH executor 仍是权威。信任边界写入 `docs/SECURITY-NOTES.md`；默认仍为 `global` / `false`。

## 0.6.134 (2026-12-04)

### English

- **Fix(acp): the stray reaper only kills `agy acp` servers this plugin spawned (PR #280, thanks @raj601822-debug).** The reaper treated every `agy acp` that was a direct child of the DSH host as "ours", but every plugin inside the host spawns from that same process, so a sibling plugin's Antigravity backend was killed every ~15 s (the status observe window) and ~60 s (the idle sweep) until its restart budget ran out. A candidate must now **prove** ownership: its `--log-file` argument must point inside this plugin's own log directory, parsed as an argument (quoted or bare) rather than substring-matched. The marker only ever proves ownership — it never identifies somebody else's process, so a sibling's server, a hand-started `agy acp` and a second DSH instance are all left alone. The 2026-11-23 leak protection is unchanged for real strays, and `reapStrayAcp: false` (or `DSH_AGY_REAP_STRAY_ACP=0`) disables the reaper for a host where it misbehaves.
- **Fix(config): the two documented reaper env vars now exist.** `docs/CONFIGURATION.md` advertised `DSH_AGY_REAP_ORPHAN_MCP` but nothing read it, and the new `reapStrayAcp` needed its own. Both are wired, with an unparseable value keeping the default instead of silently disabling a reaper. The duplicated `validateConfigValue` blocks that PR #280 added (they shadowed the existing `BOOLEAN_KEYS` / single-line rules and left four statements unreachable) are removed; `reapStrayAcp` joins `BOOLEAN_KEYS`.

### 中文

- **修复(acp)：杂散进程回收器只杀本插件自己启动的 `agy acp`（PR #280，感谢 @raj601822-debug）。** 回收器把「DSH 宿主的直接子进程」一律当作「我们的」，但同一个宿主里每个插件都从同一进程派生，于是兄弟插件的 Antigravity 后端每 ~15 秒（状态观测窗口）和 ~60 秒（空闲清扫）被杀一次，直到重启预算耗尽。现在候选进程必须**自证归属**：它的 `--log-file` 参数必须指向本插件自己的日志目录，且按「参数」解析（带引号或不带）而不是做子串匹配。该标记只用于证明「这是我的」，从不用于识别别人的进程，因此兄弟插件的服务、手工在终端启动的 `agy acp`、以及第二个 DSH 实例都不会被碰。2026-11-23 的防泄漏保护对真正的杂散进程保持不变；`reapStrayAcp: false`（或 `DSH_AGY_REAP_STRAY_ACP=0`）可在回收器行为异常的主机上整体关闭。
- **修复(config)：两个已在文档里声明的回收器环境变量现在真的生效。** `docs/CONFIGURATION.md` 一直写着 `DSH_AGY_REAP_ORPHAN_MCP`，但代码从未读取；新增的 `reapStrayAcp` 也需要自己的变量。两者都已接线，且无法解析的值保持默认，而不是静默关闭回收器。同时删除了 PR #280 在 `validateConfigValue` 里重复添加的校验块（它们遮蔽了既有的 `BOOLEAN_KEYS` 与单行规则，留下四条不可达语句）；`reapStrayAcp` 改为加入 `BOOLEAN_KEYS`。

## 0.6.133 (2026-12-04)

### English

- **Fix(mcp-bridge): the reverse bridge keeps its step route bound across `agy_tool` replay cuts, and `bridge.mjs` waits out a transient rebind (PR #277, thanks @Kanade-Tachibana2525).** During a multi-step turn the agy child keeps running while DSH replays each mirrored tool as its own `stream()` span. Each span's `finally` revoked the `DSH_MCP_ROUTE` token immediately, so for the seconds DSH spent executing the replay the child's own MCP calls answered `{ tools: [], reason: "no-step-binding" }` and `bridge.mjs` turned that into a misleading `unknown tool: <name>`. DSH 0.2.3 made it worse by re-wrapping `toolStep` into a fresh `toolSet` object on every step, which revoked the token a second time. `BridgeLease` gains `hold(until)` so a cut keeps the route alive until the recording settles, the turn aborts, or the next step hands off atomically (installing the new step before releasing the old one); re-wrapped `toolStep` declarations are compared by name so an identical re-wrap no longer revokes; `onChange` now fires when a step actually binds or releases instead of before `bind()`; and `/tools` carries an `epoch` that `bridge.mjs` uses to park on `/tools/wait` for up to `DSH_MCP_STEP_WAIT_MS` (default 1500 ms) before reporting `unknown tool: <name> (no-step-binding)`. Bounded on every exit path: recording settlement, host abort, superseded step, or the wait deadline.

### 中文

- **修复(mcp-bridge)：反向桥在 `agy_tool` 回放切口期间保持步骤路由绑定，`bridge.mjs` 会等一次短暂的重新绑定（PR #277，感谢 @Kanade-Tachibana2525）。** 多步回合里 agy 子进程一直在跑，而 DSH 会把每个镜像工具当作独立的 `stream()` 片段回放。每个片段的 `finally` 会立刻吊销 `DSH_MCP_ROUTE` 令牌，于是 DSH 执行回放的那几秒里，子进程自己的 MCP 调用拿到 `{ tools: [], reason: "no-step-binding" }`，`bridge.mjs` 又把它变成误导性的 `unknown tool: <name>`。DSH 0.2.3 让情况更糟：它每一步都把 `toolStep` 重新包成新的 `toolSet` 对象，于是令牌被二次吊销。现在 `BridgeLease` 新增 `hold(until)`：切口期间路由保持存活，直到 recording settle、回合中止，或下一步原子接管（先装新步骤再释放旧租约）；重新包裹但声明相同的 `toolStep` 按名字比较，不再误吊销；`onChange` 改为在步骤真正绑定/释放时触发，而不是 `bind()` 之前；`/tools` 返回 `epoch`，`bridge.mjs` 据此在 `/tools/wait` 上最多等待 `DSH_MCP_STEP_WAIT_MS`（默认 1500ms）再报 `unknown tool: <name> (no-step-binding)`。所有退出路径都有界：recording settle、宿主中止、步骤被取代、或等待超时。

## 0.6.132 (2026-12-04)

### English

- **Fix(provider): a third-party one-shot that borrows the session id no longer destroys the session's agy conversation (issue #275).** `@xia-sc/dsh-git` asks for a commit message with the main `sessionId`, one hand-written user message (no `id`, no `source`), its own `options.system`, and no `purpose`. The adapter read that as a chat turn: it resumed the main conversation, saw one message against a watermark of 269, called it a compaction (deleting the binding and painting a "上下文已压缩" card), and then wrote the throwaway conversation back as the session's binding. Two guards now stop that. Compaction detection requires a **compaction artifact** — a non-user message or an explicit `<compacted-summary>` — so a user-only list can never delete a binding or emit a card. And a call that is a single hand-built user message against a binding at least four times deeper is treated as a **foreign one-shot**: the binding is ignored for that call (not deleted) and `persistBinding` drops to false, so the main `conversationId` is neither resumed nor overwritten. The one-shot still runs in its own agy conversation. Deliberately narrow: `options.system` is not part of the test, because legitimate chat turns carry it too (the system-budget suite does exactly that).
- **Fix(provider): the conversation watermark is never lowered by a non-compaction shrink (issue #273 follow-up).** The dead "update the watermark downwards" branch is gone; a telemetry-pruning shrink keeps the high-water mark so a later real compaction still trips the heuristic.

### 中文

- **修复(provider)：借用 session id 的第三方一次性调用不再毁掉会话的 agy 对话（issue #275）。** `@xia-sc/dsh-git` 用主会话 `sessionId` 请求生成 commit message，只发一条手搓的 user 消息（无 `id`、无 `source`），带自己的 `options.system`，但没有 `purpose`。适配器把它当成 chat 回合：续用主会话、用 1 条消息对上 269 的水位、判定为压缩（删掉绑定并画出「上下文已压缩」卡片），最后还把那个一次性对话写回成该会话的绑定。现在两道护栏拦住它：压缩判定必须看到**压缩产物**——至少一条非 `user` 消息，或一条显式 `<compacted-summary>`——所以纯用户消息的列表永远不能删绑定或画卡片；而「单条手搓 user 消息 + 既有水位至少是其 4 倍」会被识别为**外来一次性调用**：本次调用忽略绑定（但不删除），并把 `persistBinding` 降为 false，主 `conversationId` 既不会被续用也不会被覆盖。该一次性调用仍在自己的 agy 对话里执行。判别刻意很窄：不把 `options.system` 当信号，因为合法 chat 回合同样会带它（system-budget 套件正是如此）。
- **修复(provider)：非压缩收缩不再下调会话水位（issue #273 跟进）。** 删掉了已空转的「下调水位」分支；遥测裁剪造成的收缩保留高水位，后续真实压缩仍能触发判定。

## 0.6.131 (2026-12-04)

### English

- **Fix(provider): a background call can no longer corrupt the session's conversation watermark, and the watermark is now a high-water mark (issue #273).** `resolvePromptBinding()` resolved the session binding even when `persistBinding` was false, so a `session-title` / `compaction` / host-declared aux call that shares the main `sessionId` fell through to the shrink branch and wrote a **smaller** `lastMessageCount` back to `sessions.json` while keeping the old `conversationId`. The compaction heuristic then had a lowered goalpost: a session that once compacted from 40 messages to 9 could never trip it again, and the oversized conversation (observed at 282k input tokens) stayed pinned — every turn resumed it and failed with 403 even after repeated `/compact`. Non-persisting calls now return before touching the store at all, and the watermark is monotonic per conversation: the shrink branch no longer lowers it, and both write sites (`writeSuccessBinding`, `persistBindingOnResult`) store `max(baseline, messages.length)`, with the baseline reset to zero whenever the `conversationId` changes. A shrink that is not a compaction is telemetry pruning and must not move the goalposts; a real compaction still trips the heuristic against the original depth.
- **Fix(provider,host): auxiliary calls are isolated from the main session (issue #262 follow-up).** Three gaps the #262 fix left behind: synthetic goal/plan/ask continuations, live goal/plan lookups and `RunRecording` replay were guarded by `!isCustomAux` instead of `!isAux`, so a known aux call carrying the main session's history could short-circuit or replay the main turn; host-declared purposes were missing from `isBackgroundAux`, so they ran without the bounded watchdog budget; and a whitespace-only `purpose` / `system` was treated as a real value. All aux calls now skip the continuation paths, keep the bounded background budgets (with the host's requested reasoning effort), and blank values are treated as absent.
- **Fix(provider): an unresolved `h:session:<hash>` workspace says so (issue #263).** When the id does not resolve to a session, the one-time warning now names the likely cause — another plugin or middleware rewriting `options.sessionId` — and the `workspaceRoot` workaround. Ordinary unresolved ids keep the previous wording.

### 中文

- **修复(provider)：辅助调用不再破坏会话的 conversation 水位，且水位改为只升不降（issue #273）。** `resolvePromptBinding()` 即使在 `persistBinding` 为 false 时也会解析会话绑定，于是共享主会话 `sessionId` 的 `session-title` / `compaction` / 宿主自定义 purpose 调用会落进收缩分支，把**更小**的 `lastMessageCount` 写回 `sessions.json`，同时保留旧的 `conversationId`。压缩检测的门槛因此被永久抬高：曾经 40 条压缩到 9 条的会话再也无法触发判定，那个超大会话（实测 282k input tokens）被一直续用——每回合都续上它并 403，反复 `/compact` 也无效。现在非持久化调用在触碰存储之前就直接返回；水位对同一会话**只升不降**：收缩分支不再下调，两处写入（`writeSuccessBinding`、`persistBindingOnResult`）都写 `max(基线, 本轮条数)`，且 `conversationId` 变化时基线归零。非压缩的收缩只是遥测裁剪，不该移动门槛；真实压缩仍按原始深度触发判定。
- **修复(provider/host)：辅助调用与主会话彻底隔离（issue #262 跟进）。** #262 的修复留下三处缺口：goal/plan/ask 合成续跑、live goal/plan 查询与 `RunRecording` 回放用的是 `!isCustomAux` 而不是 `!isAux`，携带主会话历史的已知辅助调用仍可能短路或回放主回合；宿主自定义 purpose 未纳入 `isBackgroundAux`，跑起来没有有界看门狗预算；纯空白的 `purpose` / `system` 被当成真实值。现在所有辅助调用都跳过续跑路径、保留有界后台预算（同时保留宿主请求的推理档位），空白值按缺省处理。
- **修复(provider)：`h:session:<hash>` 解析不到工作区时给出原因（issue #263）。** 当该 id 解析不到会话时，一次性告警现在会点明可能的原因——另一个插件或中间件改写了 `options.sessionId`——以及 `workspaceRoot` 兜底方案；普通解析失败的告警文案保持不变。

## 0.6.130 (2026-12-03)

### English

- **Fix(client,transport): `showOrchestration: false` now switches the data path off, not just the entry points (issue #269).** The toggle hid the header chip and the sidebar tab, but `/orchestration` and `/tool-seats` kept answering, and — because the chip called `useOrchestration()` *before* its visibility check — a disabled session still polled `/orchestration` every 1.2s (5s idle) while the host rebuilt the whole snapshot each time for a page that could never open. Both read routes now short-circuit with `{ ok: true, disabled: true }` (no ETag, no snapshot/tool-seat builder call), `useOrchestration(sessionId, enabled)` takes the visibility decision as a hook dependency so the poll starts and stops with the toggle, and a `disabled` answer stops the loop while staying a state rather than a failure (the panel no longer degrades to the "读取编排状态失败" copy). The tool-card seat cache treats `disabled` as terminal, so an empty table is fetched once instead of on every empty-table TTL. Covered by a route contract suite plus client tests asserting the hidden chip issues **zero** requests, the panel stops after one answer, and the seat cache is asked once.

### 中文

- **修复(客户端/传输)：`showOrchestration: false` 现在连数据通路一起关闭，而不只是隐藏入口（issue #269）。** 该开关原本只隐藏头部 chip 与侧栏 tab，`/orchestration` 与 `/tool-seats` 仍照常应答；而且 chip 是在可见性判断**之前**调用 `useOrchestration()` 的，所以禁用状态下仍每 1.2s（空闲 5s）轮询一次，宿主每次都为一个永远打不开的页面重建整份快照。现在两个只读路由在禁用时直接回 `{ ok: true, disabled: true }`（不产出 ETag，也不调用快照/席位构建器）；`useOrchestration(sessionId, enabled)` 把可见性决定变成 hook 依赖，轮询随开关启停；收到 `disabled` 时停止轮询，并把它当作**状态**而非失败（面板不会再退化成「读取编排状态失败」文案）。工具卡席位缓存把 `disabled` 记为终态，空表只取一次，而不是按空表 TTL 反复请求。新增路由契约套件与客户端测试：隐藏的 chip 发出**零**次请求、面板收到一次应答后停止、席位缓存只被问一次。

## 0.6.129 (2026-12-03)

### English

- **Fix(client): the settings sidebar no longer paints the host's default gear next to the Antigravity logo (issue #266).** The nav icon is a `::before` logo injected on the section row while the host's own gear is hidden by stylesheet rules. Those rules were child combinators — `> svg` and `> [class*="icon"] > svg` — so they matched only the two DOM shapes the plugin had seen. Current DSH builds wrap the gear in a container whose class carries no `icon` token, one level deeper, and the gear survived: the row painted both glyphs side by side. The hide rule is now a descendant match (`[data-dsh-agy-nav-icon] svg`), which is safe because the row's label is text and the logo is a background image on `::before` — nothing inline-SVG in that row is meant to stay painted. Only the glyph is hidden, never the row or its label, so a future host that puts an unrelated icon there degrades to a cosmetic gap instead of an invisible menu entry. A new suite asserts this through jsdom's real stylesheet cascade at all three wrapper depths; asserting on the emitted CSS text would have passed the broken selectors.

### 中文

- **修复(客户端)：设置侧栏不再在 Antigravity 图标旁同时画出宿主默认齿轮（issue #266）。** 导航图标是注入到 section 行上的 `::before` logo，宿主自带的齿轮由样式表规则隐藏。那两条规则是子代选择器——`> svg` 与 `> [class*="icon"] > svg`——只覆盖插件见过的两种 DOM 形状。当前 DSH 构建把齿轮包在一个类名不含 `icon` 的容器里（深了一层），齿轮因此幸存，该行同时画出两个图标。现在隐藏规则改为后代匹配（`[data-dsh-agy-nav-icon] svg`）：这是安全的，因为该行的标题是文本、我们的 logo 是 `::before` 上的背景图，行内没有任何应当继续绘制的内联 SVG。只隐藏图形，绝不隐藏整行或标题，因此未来宿主若在此处放入无关图标，最坏也只是留出一点空隙，而不会让菜单项变成隐形。新增测试套件通过 jsdom 真实层叠在三种包裹深度上断言；若只断言 CSS 文本，坏选择器同样会通过。

## 0.6.128 (2026-12-03)

### English

- **Fix(media): a four-slash `file:////C:/…` URL now resolves on Windows too.** `fileURLToPath()` rejects that legacy form on Windows, and the manual fallback kept the path as `//C:/…`; `existsSync()` then failed, so a media reference in that shape returned nothing. The drive letter is the root, so the fallback now strips leading slashes before a drive letter while leaving UNC (`//server/share`) untouched. Found by the 2026-12-03 review: the existing suite already asserted "every platform", but CI only runs Linux, so the Windows branch had never executed.

### 中文

- **修复(媒体)：四斜杠 `file:////C:/…` 在 Windows 上也能解析。** `fileURLToPath()` 在 Windows 会拒绝这种遗留形式，手动兜底又把路径保留成 `//C:/…`；`existsSync()` 因此失败，这种形态的媒体引用会返回空。盘符就是根，兜底现在会在盘符前去掉多余的前导斜杠，同时保持 UNC（`//server/share`）不变。该问题由 2026-12-03 的全面体检发现：既有测试早已断言「每个平台」，但 CI 只在 Linux 上跑，Windows 分支从未真正执行。

## 0.6.127 (2026-12-02)

### English

- **Fix(provider): a host plugin's own `purpose` no longer crashes the turn, and such calls run as background work (issue #262).** `@deepseek-ai/dsh-timeline` calls the model with `purpose: 'timeline-report'`; `dsh-llm` lets producer packages declare their own purposes and states that a forwarding adapter may accept any string, but `purposePolicy()` looked the value up in a five-entry record and returned `undefined`, so `streamAttempt` threw `Cannot read properties of undefined (reading 'pinLowEffort')` on every background report (one session logged 179 consecutive failures). An undeclared purpose is now a first-class host-auxiliary call: read-only `plan` mode, no mirrored tool cards, no persisted conversation binding, and the neutral `aux-cwd` workspace so a report does not pay the project prefix. It keeps the reasoning effort the host asked for — pinning `low` would have silently discarded timeline's `reportReasoningEffort`. Because a level-0 report borrows the main session history as its message prefix, the synthetic goal / plan / ask continuations and recording resumption are switched off for these calls, and a non-empty `options.system` is forwarded (level-1+ summaries carry their JSON schema and style there) while an absent one never inherits the main system prompt. Declared purposes keep their existing policies byte for byte.
- **Fix(provider): the whole system prompt survives a mid-session model switch (issue #261).** `dsh-system-prompt` sends the full prompt as the first `role: 'system'` message and later changes as incremental patches (a supersession notice plus the changed sections); only a full rebuild carries `source.reset === true`. `systemDelta()` took `messages.findLast()`, so after switching to an Antigravity model mid-conversation only the ~138-character patch was forwarded and the main prompt — including the Timeline planning rules — was lost, which is also why `timeline_tree` / `timeline_tasks` were never called. It now folds every system message in order and starts a new epoch at each `reset`, so the hash stays stable and the next turn still dedupes. An explicit `options.system` still wins.
- **Fix(mcp): the reverse bridge binds a step again on DSH 0.2.3 (issue #260).** DSH 0.2.3 renamed the step-owned tool selection on the `system-prompt/assemble` context from `toolSet` (`ResolvedToolSet`, with `view(scope)`) to `toolStep` (`ToolStep`, with `declarations`). `BridgeSteps.capture()` required `toolSet`, so it silently stored nothing, no step was ever minted, agy never received `DSH_MCP_ROUTE`, and `/tools` answered an empty list forever — the bridge looked connected while exposing zero tools. Both shapes are now accepted, the adapted `view(scope)` still refuses any scope but the step's own agent, and `tools.execute()` receives `toolSet` and `toolStep` side by side so either host revision reads its own field. The payload was extracted to `src/host/bridge-execute-payload.ts`: it has now grown once per host revision (0.2.1 single call, 0.2.2 batch, 0.2.3 `toolStep`) and broke the bridge in production each time, so it gets its own module and regression suite.
- **Fix(pool): the system-HOME primary account is seeded on a first install only — deleting it is now final.** `bootstrapDefaultAccount` used to re-create `acc_primary` on every start whenever no `systemHome` account was present, so a user who deliberately deleted that row got it back after each restart. Only a genuinely fresh install (no `pool.json` and no `pool.json.last-good`) now seeds it, and the decision is recorded as `primarySeeded` in `pool.json` (written when seeding, and back-filled for pre-marker pools that already lack the slot, so upgrading does not resurrect a deleted row either). Loading an existing pool still never rewrites account data. Signing the system account in again (`/agy auth`) is the explicit way back and now materializes the primary row itself (`materializePrimaryAccount`) instead of falling back to `accounts[0]` — that fallback used to relabel a backup slot with the system account's email and quota state after the primary had been deleted. A corrupt `pool.json` with no last-good snapshot is not treated as a first install: it starts empty with a `.corrupt-*` forensic copy and the user adds an account explicitly.

### 中文

- **修复(provider)：宿主插件自定义的 `purpose` 不再让回合崩溃，且这类调用按后台任务处理（issue #262）。** `@deepseek-ai/dsh-timeline` 以 `purpose: 'timeline-report'` 调用模型；`dsh-llm` 允许生产者包声明自己的 purpose，并明确转发适配器可以接受任意字符串，但 `purposePolicy()` 只在五项记录里查表、查不到返回 `undefined`，于是 `streamAttempt` 每次后台报告都抛 `Cannot read properties of undefined (reading 'pinLowEffort')`（有会话连续失败 179 次）。现在未声明的 purpose 是一等宿主辅助调用：只读 `plan` 模式、不镜像工具卡片、不持久化会话绑定、走中性 `aux-cwd` 工作区，报告不必为项目前缀付费。它保留宿主要求的推理档位——钉死 `low` 会静默丢掉时间线的 `reportReasoningEffort`。由于 Level 0 报告借用主会话历史作为消息前缀，这类调用关闭了 goal / plan / ask 合成续跑与 recording 续跑判定；显式非空的 `options.system` 会被转发（Level 1+ 汇总把 JSON Schema 与文风放在那里），而缺失时绝不继承主系统提示。已声明的 purpose 行为逐字节不变。
- **修复(provider)：中途切模型后整段系统提示不再丢失（issue #261）。** `dsh-system-prompt` 首条 `role:'system'` 携带完整提示，之后只在切模型/改 section 时追加**增量补丁**（一段 supersession 通知 + 变更内容），只有全量重建才带 `source.reset === true`。`systemDelta()` 用 `messages.findLast()` 只取最后一条，于是中途切到 Antigravity 模型后只转发了约 138 字符的补丁，主系统提示（含 Timeline 规划规则）整体丢失——这也是 `timeline_tree` / `timeline_tasks` 从不被调用的原因。现在按顺序折叠全部 system 消息，并在每个 `reset` 处开启新纪元，哈希保持稳定、下一轮照常去重。显式 `options.system` 仍然优先。
- **修复(mcp)：DSH 0.2.3 上反向桥重新绑定步骤（issue #260）。** DSH 0.2.3 把 `system-prompt/assemble` 上下文里的步骤工具集从 `toolSet`（`ResolvedToolSet`，带 `view(scope)`）改名为 `toolStep`（`ToolStep`，带 `declarations`）。`BridgeSteps.capture()` 只认 `toolSet`，于是静默什么都没存、步骤从未绑定、agy 进程拿不到 `DSH_MCP_ROUTE`、`/tools` 永远返回空列表——桥看起来连着，却暴露 0 个工具。现在两种形状都接受，适配出的 `view(scope)` 依旧拒绝除本步骤 agent 之外的任何 scope，`tools.execute()` 同时携带 `toolSet` 与 `toolStep`，各版本读自己那个字段。载荷已抽到 `src/host/bridge-execute-payload.ts`：它每个宿主版本都要长一次（0.2.1 单次调用、0.2.2 批量、0.2.3 `toolStep`），且每次都把桥打挂，因此单独成模块并配回归测试。
- **修复(账号池)：系统 HOME 主账号只在首次安装时播种，删除后不再自动加回。** 以前只要池里没有 `systemHome` 账号，`bootstrapDefaultAccount` 就会在每次启动时重建 `acc_primary`，用户刻意删掉这一行后重启又冒出来。现在只有真正的首次安装（`pool.json` 与 `pool.json.last-good` 都不存在）才会播种，并把决定写入 `pool.json` 的 `primarySeeded`（播种时写入；升级前的老池若已缺失该行，则只回填标记、不重建，因此升级也不会复活被删的主账号）。加载已有池依旧不重写账号数据。想让系统账号回来，走 `/agy auth` 显式登录：它现在由 `materializePrimaryAccount()` 就地重建主账号行，而不再回落到 `accounts[0]`——那个回落会在主账号被删后把系统账号的邮箱与配额状态挂到某个备用账号上。损坏且无 last-good 快照的 `pool.json` 不算首次安装：池以空集启动、保留 `.corrupt-*` 取证副本，由用户显式添加账号。
## 0.6.126 (2026-12-02)

### English

- **Docs: `docs/CONFIGURATION.md` says `respectExternalSignIn` defaults to `true`, as it has since v0.6.124.** The default was turned on in v0.6.124 without a note in these release notes, and the configuration table — the one place that documents defaults — kept saying `false`, so a reader would expect the opposite of what the plugin does. The row now gives the right default, says since when, and says that `false` restores the earlier behaviour (re-asserting the saved primary over an external sign-in).
- **Test: documented defaults can no longer drift from the code.** A new test reads every default in `CONFIGURATION.md` that carries an environment variable and compares it with `defaultConfig()`. It understands the table's two legitimate spellings — a platform-dependent default ("`true` on Windows, `false` elsewhere") and a string in single quotes — so it reports only real drift; on the tree as it stood it reported exactly this one.
- **Note on v0.6.124: it was never published to npm.** Its CI failed on the Linux runner (a media-route test, fixed in v0.6.125). Everything in it reaches npm users through v0.6.125; the GitHub release for 0.6.124 now says so.

### 中文

- **文档：`docs/CONFIGURATION.md` 中 `respectExternalSignIn` 的默认值为 `true`，自 v0.6.124 起如此。** 该默认值在 v0.6.124 被打开，版本说明里没有提及，而配置表——唯一记录默认值的地方——一直写着 `false`，读者会得到与插件实际行为相反的预期。现在这一行给出了正确的默认值、说明自何时起、并说明设为 `false` 可恢复早先的行为（用已保存的主账号覆盖外部登录）。
- **测试：文档里的默认值不会再与代码漂移。** 新增一条测试，读取 `CONFIGURATION.md` 中每个带环境变量的默认值并与 `defaultConfig()` 比对。它理解配置表的两种合法写法——平台相关的默认值（"`true` on Windows, `false` elsewhere"）与单引号字符串——因此只对真实漂移报错；在修正前的代码上，它报告的恰好就是这一处。
- **关于 v0.6.124：它从未发布到 npm。** 其 CI 在 Linux runner 上失败（一个媒体路由测试，已在 v0.6.125 修复）。它的全部内容通过 v0.6.125 到达 npm 用户；0.6.124 的 GitHub Release 上已注明这一点。

## 0.6.125 (2026-12-02)

### English

- **Fix(media): a four-slash `file:////…` URL resolves on Linux again (release blocker).** v0.6.124 is tagged and released on GitHub but **could not be published to npm**: its coverage gate failed on the Linux runner in a media-route test. The cause is a platform difference, not the test — `fileURLToPath` returns `//tmp/a.png` for a four-slash URL everywhere, macOS folds the leading `//` in `resolve()` while Linux keeps it, so the file no longer existed as far as the route was concerned. agy still emits that legacy form, so on Linux those images stopped loading. The path is canonicalised to one leading slash after the `file://` conversion, in both the `fileURLToPath` branch and the manual fallback; interior slashes, bare root references and Windows UNC paths are untouched, as are the confinement rules. Verified on macOS; the Linux behaviour is what this release's CI run confirms.
- **Also shipping: everything in v0.6.124 below**, which npm users have not been able to install yet — fixes for #256 (background-work detection across DSH-side jobs), #257 (`notifications/tools/list_changed` now really sent), #258, and the ACP / quota / MCP retry and warm-up hardening.

### 中文

- **修复(媒体)：四斜杠的 `file:////…` URL 在 Linux 上重新可解析（发布阻塞）。** v0.6.124 在 GitHub 上已打 tag、建了 Release，但**没能发到 npm**：覆盖率门禁在 Linux runner 上的一个媒体路由测试里失败了。原因是平台差异而非测试本身——对四斜杠 URL，`fileURLToPath` 在所有平台都返回 `//tmp/a.png`，macOS 的 `resolve()` 会折叠前导的 `//`，Linux 则保留，于是从路由看来文件不存在。agy 仍会发出这种旧写法，所以在 Linux 上这些图片停止加载。现在路径在 `file://` 转换后被规范化为单个前导斜杠（`fileURLToPath` 分支与手工回退分支都处理）；中间的斜杠、纯根引用、Windows UNC 路径，以及各项限制规则均未改动。已在 macOS 上验证；Linux 上的行为以本次发布的 CI 结果为准。
- **同时带上 v0.6.124 的全部内容**（见下）——npm 用户此前一直装不到它：#256（跨 DSH 侧 job 的后台工作判定）、#257（`notifications/tools/list_changed` 真正发出）、#258 的修复，以及 ACP / 配额 / MCP 重试与预热的加固。

## 0.6.124 (2026-12-02)

### English

- **Feat(visibility, subagents): add independent `showOrchestration` and `nativeSubagents` opt-outs, dedupe snapshots, and keep background tasks out of the subagent counter (issue #258).**
  - `showOrchestration` (default `true`, env `DSH_AGY_SHOW_ORCHESTRATION`) hides the header Orchestration chip (`编排`), orchestrator planner/executor rows, and `gemini-pro-orchestrator*` picker entries (via `/status` & `/config` picker refresh) while direct `resolveModel()` lookups remain intact.
  - `nativeSubagents` (default `true`, env `DSH_AGY_NATIVE_SUBAGENTS`) hides the standalone header subagent counter pill, injects a foreground prompt notice prohibiting AGY's built-in subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `browser_subagent` while never restricting bridged `mcp_*` tools), denies those tools in ACP `session/request_permission` even under `skip` mode, and emits one visible warning step if attempted.
  - `snapshotSessionSubagents()` and `snapshotSubagents()` now deduplicate items by `conversationId`, and `SubagentControl` filters out `Background Task` / `task:*` entries so background commands no longer masquerade as live native subagents.
- **Fix(mcp): advertise and emit MCP `notifications/tools/list_changed` when step-bound tools update, and clarify `no-step-binding` on `/tools` (issue #257).** `bridge.mjs` watches a long-poll `ToolChangeHub` after `initialize` and pushes `notifications/tools/list_changed` whenever `enterBridgeStep` binds or releases a step or `/config` updates bridge settings; empty `/tools` responses now explain `reason: 'no-step-binding'`.
- **Fix(background): recognize bounded structured markdown status announcements for the single continuation nudge (issue #256).** Multi-line status updates with headings or bullet lists (<= 800 chars, without code blocks or conclusion verdicts, whose trailing lines end on an explicit pending-work commitment) now qualify for the single bounded wakeup alongside single-paragraph lines.
- **Fix(acp, provider, quota, warmup, client): harden retry gating, banner holding, slot/MCP hygiene, and warmup UI.** Hold potential transient `⚠` banners in `AcpBannerGate` until complete, classify retryable network/404/capacity failures across CLI & ACP without misreporting 401/auth, guard external system-HOME slots and orphan MCP cleanup, update cached model lineup alignment (`agy 1.5.21`), and surface unactivated / per-card warmup status cleanly in the console.

### 中文

- **新增(可见性 / 子代理)：独立提供 `showOrchestration` 与 `nativeSubagents` 开关、快照按 ID 去重，且后台任务不再冒充子代理计数（issue #258）。**
  - `showOrchestration`（默认 `true`，环境变量 `DSH_AGY_SHOW_ORCHESTRATION`）可关闭头部「编排」按钮、模型设置页的编排角色行与选择器里的 `gemini-pro-orchestrator*` 入口，同时保留显式 model ID 的 `resolveModel()` 解析并在切换时即时刷新选择器。
  - `nativeSubagents`（默认 `true`，环境变量 `DSH_AGY_NATIVE_SUBAGENTS`）可隐藏头部独立子代理计数胶囊，在非辅路回合注入禁用 AGY 原生子代理工具（`invoke_subagent` / `define_subagent` / `manage_subagents` / `browser_subagent`，绝不影响 `mcp_*` 桥接工具）的指令，在 ACP `session/request_permission` 中（即使处于 `skip` 模式）直接拒绝这些原生工具，并在首次触发时记录一条可见告警。
  - `snapshotSessionSubagents()` 与 `snapshotSubagents()` 按 `conversationId` 去重，`SubagentControl` 与 `SessionStatus` 过滤 `Background Task` / `task:*` 条目，防止后台命令充当子代理计数。
- **修复(mcp)：当步骤绑定工具变化时主动推送 `notifications/tools/list_changed`，并在 `/tools` 空返回时给出 `reason: 'no-step-binding'`（issue #257）。** `bridge.mjs` 在 `initialize` 后挂载长轮询监听 `ToolChangeHub`，当 `enterBridgeStep` 绑定/释放步骤或 `/config` 修改桥接配置时实时通知 DSH 刷新工具清单。
- **修复(后台)：支持有界结构化 Markdown 进度宣告的单次续接唤醒（issue #256）。** 当回复为 800 字以内、含标题或列表但无代码块与总结性结论词、且末尾明确承诺「完成后立即汇报/继续」的状态更新时，触发一次有界续跑，真正完成的报告与代码块继续严格排除。
- **修复(acp / 配额 / 预热 / 客户端)：加固重试分类、瞬态横幅缓冲、凭据槽与 MCP 清理及预热界面展示。** 通过 `AcpBannerGate` 缓冲多块 `⚠` 瞬态横幅，统一 CLI/ACP 侧 404/网络/容量错误的可重试分类而不误报鉴权失败，强化外部系统 HOME 凭据保护与孤儿 MCP 清理，对齐 `agy 1.5.21` 线上目录并完善控制台每张账号卡的预热状态展示。

## 0.6.123 (2026-12-02)

### English

- **Fix(acp, background): a session with live background work is no longer evicted while idle (merges PR #253 by @franksong2702).** An idle `agy acp` process was retired on a timer that only asked whether a prompt was running — not whether the process was still doing anything for the user. A backgrounded `run_command` (a daemon, or one that outlived its wait), a recurring `schedule({ CronExpression })`, a pending one-shot timer or an alive subagent therefore lost their host mid-flight, and recurring crons were dropped outright. A new `ActiveWorkGuard` now checks, before any idle eviction, whether the process has direct non-MCP worker children (read off the event loop, as in #229) or standing session work, and keeps it; each entry is re-verified against agy's own records every time, so nothing is retained after the work is really over. This is independent of `backgroundWakeup`, whose default stays off.
- **Fix(acp): releasing a turn for a one-shot timer no longer kills its background work (merges PR #253 by @franksong2702).** The release of #225 sends `session/cancel`, and agy answers that by stopping the whole cascade tree — so a turn that armed a timer next to a daemon, a cron or a subagent took them all down. The release is now skipped whenever the turn or the session owns such work; the turn simply stays open, as it did before #225.
- **Fix(quota): a repeated model-scoped 429 no longer cancels the whole session (merges PR #252 by @franksong2702).** The first model-scoped failure recorded its family in the live controller's "cooled" set before returning, so the second one fell through to the family path: the session was cancelled and, on ACP, every running background task with it. A model-scoped failure now returns before it touches that set and is de-duplicated per model, so an image model that runs out stays an image-model problem.
- **Fix(acp): a transient upstream `NOT_FOUND (code 404)` is recognised as a status banner (merges PR #254 by @Ronnoc).** agy reports it as one or two lines of assistant text and a normal end of turn, which settled as a green reply carrying the error. It is now handled like the 401 / 503 / 504 banners: a banner-only turn discards the process and falls back, a trailing one fails cleanly and stays retryable. The rule is anchored on the status glyph, so a tool's own "not found" is never mistaken for it.

### 中文

- **修复(acp / 后台)：有活后台工作的会话不再被当作空闲淘汰（合并 PR #253，作者 @franksong2702）。** 空闲的 `agy acp` 进程此前按一个只问"有没有提示在跑"的定时器退役——不问这个进程是否还在为用户干活。于是转后台的 `run_command`（守护进程，或超过等待时间仍在运行的命令）、周期性的 `schedule({ CronExpression })`、待触发的一次性定时器、以及存活的子代理，都会在半途失去宿主；周期性 cron 更是被直接丢弃。新增的 `ActiveWorkGuard` 在任何空闲淘汰前检查该进程是否有**非 MCP 的直系工作子进程**（在事件循环之外读取，与 #229 一致）或持久的会话工作，有则保留；每个条目在每次评估时都对照 agy 自己的记录重新核实，工作真正结束后不会被继续保留。它独立于 `backgroundWakeup`，后者默认仍为关闭。
- **修复(acp)：为一次性定时器释放回合时，不再连带杀掉后台工作（合并 PR #253，作者 @franksong2702）。** #225 的释放会发送 `session/cancel`，而 agy 以"停止整棵级联树"来回应——于是回合在守护进程、cron 或子代理旁边上了定时器，就把它们一起带走了。现在只要回合或会话拥有这类工作，就跳过释放；回合保持打开，与 #225 之前一致。
- **修复(配额)：重复的模型级 429 不再取消整个会话（合并 PR #252，作者 @franksong2702）。** 第一次模型级失败在返回前把自己的家族记进了实时控制器的"已冷却"集合，于是第二次落到了家族路径上：会话被取消，在 ACP 上还会连带取消所有正在运行的后台任务。模型级失败现在在触碰该集合之前就返回，并按模型去重——图像模型额度用完，只是图像模型的问题。
- **修复(acp)：上游临时的 `NOT_FOUND (code 404)` 被识别为状态横幅（合并 PR #254，作者 @Ronnoc）。** agy 把它当作一两行助手文本加正常结束发回来，此前会落成一条带着错误文字的绿色回复。现在它与 401 / 503 / 504 横幅同样处理：仅横幅的回合丢弃进程并回退，尾部横幅则干净失败且保持可重试。规则锚定在状态图标上，工具自己的"未找到"不会被误认。

## 0.6.122 (2026-12-02)

### English

- **Fix(accounts): a plan upgrade shows up within a day, without a manual sync (issue #250).** The background quota refresh skipped the `agy acp` tier probe for every account whose tier was already ACP-verified, so it only ran again on a manual sync — an account upgraded from Pro to Ultra kept its Pro badge indefinitely, because the quota summary cannot tell the two plans apart. A verified tier is now re-checked once its re-verify window has elapsed (24 hours): the badge follows the subscription within a day, and no poll starts an `agy acp` child more often than that. Only a real answer restarts the window; a failed probe falls back to the existing back-off and never counts as a fresh verification.
- **Fix(accounts): the discovered model catalog outranks stale quota buckets for Claude / GPT-OSS access (merges PR #251 by @Ronnoc).** Quota buckets only ever merge, so an account that lost third-party access kept showing Claude and GPT-OSS bars — and an active cooldown for a family it can no longer use — as long as old buckets lingered. When the account's own `agy models` catalog is available it is now authoritative, matching how the per-model rows already decide; the cached buckets and cooldowns remain the fallback when discovery has not answered.
- **Fix(accounts): a Gemini-only account keeps its expand control (merges PR #251 by @Ronnoc).** Hiding the "Claude & GPT-OSS" toggle for accounts without those families also hid the per-model breakdown of their Gemini models. The toggle stays whenever there are model details to show, labelled "expand models" when neither secondary family is available, and the collapsed cooling hint no longer lists a family the account cannot use.

### 中文

- **修复(账号)：套餐升级后一天内徽标自动更新，无需手动同步（issue #250）。** 后台配额刷新会跳过所有“已由 ACP 验证过档位”的账号，探测只在手动同步时才再跑——于是从 Pro 升级到 Ultra 的账号会无限期显示 Pro，因为配额摘要根本分不出这两个套餐。现在已验证的档位在复核窗口（24 小时）到期后会被重新检查：徽标在一天内跟上订阅，且任何轮询起 `agy acp` 子进程的频率都不会高于此。只有真实应答才会重置窗口；探测失败走既有的退避重试，绝不会被算作一次新的验证。
- **修复(账号)：判定 Claude / GPT-OSS 权限时，按账号发现的模型清单优先于过期的配额桶（合并 PR #251，作者 @Ronnoc）。** 配额桶只会合并、不会清除，所以失去第三方权限的账号只要旧桶还在，就会一直显示 Claude 与 GPT-OSS 的配额条——甚至是一个它已无法使用的家族的生效中冷却。现在只要该账号自己的 `agy models` 清单可用，就以它为准（与每模型行的判定方式一致）；发现尚未回答时，仍回退到缓存的配额桶与冷却。
- **修复(账号)：纯 Gemini 账号保留展开控件（合并 PR #251，作者 @Ronnoc）。** 为没有这两个家族的账号隐藏“展开 Claude 与 GPT-OSS”开关时，把 Gemini 模型的逐模型明细也一并藏掉了。现在只要有可展示的模型明细，开关就保留；两个次级家族都不可用时标签改为“展开模型”，折叠态的冷却提示也不再列出账号无法使用的家族。

## 0.6.121 (2026-12-02)

### English

- **Fix(accounts): the "Expand Claude & GPT-OSS quotas" section appears only for accounts that can use those families (merges PR #249 by @Ronnoc).** A Gemini-only account no longer shows an expand toggle that leads to two empty quota bars. Access is read from the account's cached quota bucket, an active cooldown, or its discovered per-account catalog — the same evidence the panel already lists — and each bar renders only for a family the account actually has.
- **Fix(accounts): an account nobody has asked about yet keeps its expand entry.** As merged, the check answered "no access" whenever it found none of that evidence — which is the normal state of a freshly added account until its first quota poll and model discovery have run. The control would have vanished for exactly the user who had just added an account, then come back on its own. "No access" now needs evidence that the account was ever asked (a stored quota bucket, a cooldown it once served, or an answer from discovery); once any of them lands the behaviour is the PR's.
- **Docs: the agy 1.5.21 model lineup drift is recorded, not applied.** `agy models` on 1.5.21 stops listing the whole Argon family, every 3.x Flash, 3.1 Pro and both Claude families, and adds `gemini-4-hydrogen-xhigh` plus two Orchestrator tiers, while v0.6.120 only followed the 3.8 Flash retirement. The evidence points at account-scoped visibility rather than a global retirement — 1.5.21 shipped without release notes, model visibility has always depended on sign-in and account type, the same machine's 1.5.20 discovery still lists Claude, and four families leaving at once appears in no changelog — so the offline fallback lineup is left as it is rather than removing models users may still be able to run. The backlog records both outcomes and how to tell them apart.

### 中文

- **修复(账号)：只有能使用 Claude / GPT-OSS 的账号才显示“展开 Claude 与 GPT-OSS 配额”（合并 PR #249，作者 @Ronnoc）。** 纯 Gemini 账号不再出现一个点开后只有两条空配额条的开关。权限依据与面板已有的信息同源——账号缓存的配额桶、生效中的冷却、或其按账号发现的模型清单——并且每个家族的配额条只在账号确实拥有该家族时渲染。
- **修复(账号)：尚未被询问过的账号保留展开入口。** 按合并时的写法，只要找不到上述任何依据就判为“无权限”——而这对刚添加的账号是常态，要到首次配额轮询和模型发现跑过为止。于是这个控件恰好在用户刚添加账号后消失，之后又自己回来。现在“无权限”需要账号**曾被询问过**的证据（已存的配额桶、曾服务过的冷却、或发现给出的答案）；其中任一落地后，行为与 PR 完全一致。
- **文档：记录 agy 1.5.21 的型号清单漂移，但不照单应用。** 1.5.21 的 `agy models` 不再列出整个 Argon 家族、所有 3.x Flash、3.1 Pro 与两个 Claude 家族，新增 `gemini-4-hydrogen-xhigh` 与两个 Orchestrator 档位；而 v0.6.120 只跟随了 3.8 Flash 的退役。证据指向**账号可见范围**而非全局退役——1.5.21 没有发布说明、模型可见性一直取决于登录身份与账号类型、同一台机器上 1.5.20 的发现结果仍含 Claude、四大家族同时消失不见于任何版本说明——因此离线兜底清单保持原样，不去删除用户可能仍能运行的模型。待办里记录了两种结论及区分方法。

## 0.6.120 (2026-12-01)

### English

- **Fix(models): follow Antigravity's 2026-11-30 retirement of Gemini 3.8 Flash (merges PR #248 by @elexstra).** Every default that still reached for `gemini-3.8-flash` — translation (`/tsl`), warmup probes, side questions, image-model auto-selection and the cross-account auxiliary fallback — now prefers `gemini-4-hydrogen`, which `agy models` on 1.5.20 still lists on every plan. Defaults alone are not enough: persisted `runtime-overrides.json` values outrank the default layer, so `resolveModelSlug()` and `toCliWarmupModel()` rewrite the old ids (`gemini-3.8-flash`, `-tiered`, `gemini-3-flash`) onto Hydrogen for existing users. `PREFERRED_GEMINI_FLASH` stays only as a migration source and as a conditional choice when an older catalog still offers it. `DEFAULT_FALLBACK_MODELS` is deliberately unchanged: it is read only after discovery has failed, and one account's catalog cannot distinguish a Pro-tier lineup from the full reachable set. README, configuration docs, locale placeholders and the `/tsl` help text follow the new default.

### 中文

- **修复(模型)：跟进 Antigravity 于 2026-11-30 下线 Gemini 3.8 Flash（合并 PR #248，作者 @elexstra）。** 所有仍指向 `gemini-3.8-flash` 的默认路径——翻译（`/tsl`）、预热探针、旁路问答、生图自动选型与跨号辅助兜底——现在优先使用 `gemini-4-hydrogen`（`agy 1.5.20` 的 `agy models` 在每个档位仍列出它）。只改默认值不够：持久化的 `runtime-overrides.json` 会压过默认层，因此 `resolveModelSlug()` 与 `toCliWarmupModel()` 会把旧 id（`gemini-3.8-flash`、`-tiered`、`gemini-3-flash`）重写到 Hydrogen，老用户不会被钉在死 id 上。`PREFERRED_GEMINI_FLASH` 仅作为迁移源保留，并在旧目录仍提供该模型时作为条件选择。`DEFAULT_FALLBACK_MODELS` 刻意未动：它只在发现失败后读取，单个账号的目录无法区分 Pro 档阵容与全部可达模型。README、配置文档、四份 locale 占位串与 `/tsl` 帮助文案同步更新。

## 0.6.119 (2026-11-30)

### English

- **Fix(client): the code view no longer collides with the host's own code row (issue #246).** A keyed slot allows one entry per (key, priority) and the lowest priority renders. The host registers `run_code` in `tool.call.toolview` at the default 0 and so did this plugin, so whoever registered second threw — and when that was the host's generator, which has no catch, every page load logged an uncaught error and its next row (`cua_run_code`) never registered. Our entry now sits at priority -1: still the one that renders (the mirror-in-`run_code` takeover depends on it), no longer sharing a priority with the host. Each registration is wrapped on its own, so a future collision degrades to a warning instead of taking the other view down.
- **Fix(mcp): dead bridge registrations are pruned even with the bridge off (issue #243).** Pruning lived inside the config writer, which only runs when the bridge starts — so with `mcpBridge: false` (now the default) a host that had been force-killed left `dsh-tools-<port>` entries behind, and every agy spawn dialled an MCP server that no longer exists: startup delay, log noise, and a reused port would hand the session the wrong tool set. The predicate moved to `host/mcp-registry-prune.ts` and runs on every start for every registry target, regardless of `mcpBridge`; a clean file is not rewritten, an unparsable one is left alone, and a live concurrent host's entry plus foreign servers are kept. The registry-path helpers moved to `mcp-registry.ts` (the bridge re-exports them) to stay inside the line budget.
- **Feat(mcp): opt-in `mcpAlwaysLoadMaxBytes` keeps oversized bridged tools lazy (merges PR #244 by @hssqz).** On `agy` 1.5.20 over ACP, a tool server whose always-loaded tools exceed roughly 8 KB cumulatively loses the larger ones entirely ("tool … is not enabled for server …"), while the same tools declared lazy stay callable. With the cap set, tools above it omit `antigravity/alwaysLoad` and are discovered on demand; everything at or below it is unchanged. **Default 0 = disabled, so nothing changes unless you set it** — via `DSH_AGY_MCP_ALWAYS_LOAD_MAX_BYTES`, `runtime-overrides.json`, or `POST /plugins/agy-link/config`. This supersedes the rejected #234, which would have applied the cap to every tool by default.
- **Docs: switching to another plugin's model compacts with this provider first (issue #245).** DSH prices a model switch against the target model's window but summarises with the session's previous model unless `compaction.summarizationProvider` / `summarizationModel` are configured; with a drained Antigravity pool that turns a switch into `Cannot switch to …: context compaction failed: All Antigravity accounts are unavailable …`. The known-gaps note records the mechanism and the two ways out (point the summariser at an always-available provider, or make the pool servable at switch time).

### 中文

- **修复(client)：代码视图不再与宿主自带的代码行撞车（issue #246）。** keyed 槽位同一 (key, priority) 只允许一条，且**数字最小的渲染**。宿主在 `tool.call.toolview` 里以默认优先级 0 注册 `run_code`，本插件也是 0，于是后注册的一方抛错——当抛在宿主那个没有 try/catch 的生成器里时，每次页面加载都会留下一条未捕获错误，它紧跟着的 `cua_run_code` 行也注册不上。现在我们的条目用 -1：仍是渲染的那一条（`run_code` 内回放镜像卡片的接管依赖这一点），但不再与宿主共用优先级。两个注册各自独立包裹，将来任何一处冲突都降级成警告，而不是把另一个视图一起拖垮。
- **修复(mcp)：即使桥关闭，也会清理死掉的桥注册（issue #243）。** 清理逻辑原先在写配置的函数里，而它只在桥启动时运行——于是 `mcpBridge: false`（现在也是默认值）时，被强杀的宿主留下的 `dsh-tools-<port>` 条目没人管，之后每次启动 agy 都会去拉起一个已经不存在的 MCP 服务：启动变慢、日志噪声，端口若被复用还会把会话接到错误的工具集上。判定逻辑移到 `host/mcp-registry-prune.ts`，在每次启动时对每个注册表目标运行，**不看 `mcpBridge`**；干净的文件不会被重写、无法解析的文件原样保留、并行宿主的活条目与外来服务器一律保留。注册表路径相关的函数移到 `mcp-registry.ts`（桥再导出），以守住行数预算。
- **特性(mcp)：可选开关 `mcpAlwaysLoadMaxBytes` 让超大的桥接工具保持惰性（合并 PR #244，作者 @hssqz）。** 在 `agy` 1.5.20 的 ACP 下，若某工具服务器的 always-load 工具累计超过约 8 KB，其中较大的会被整个丢掉（“tool … is not enabled for server …”），而同样声明为惰性的工具仍可调用。设置上限后，超过上限的工具不再带 `antigravity/alwaysLoad`，改为按需发现；未超过的完全不变。**默认 0 = 关闭，不设置就不改变任何行为**——可通过 `DSH_AGY_MCP_ALWAYS_LOAD_MAX_BYTES`、`runtime-overrides.json` 或 `POST /plugins/agy-link/config` 开启。它取代了此前被否掉的 #234（那个版本会对所有工具默认套用上限）。
- **文档：切换到其它插件的模型时，会先用本 provider 压缩上下文（issue #245）。** DSH 用**目标**模型的窗口来估算这次切换，但摘要调用用的是会话**上一个**模型，除非配置了 `compaction.summarizationProvider` / `summarizationModel`；号池为空时，这就会把切换变成 `Cannot switch to …: context compaction failed: All Antigravity accounts are unavailable …`。已知问题文档记录了该机制与两条出路（把摘要指向一个始终可用的 provider，或让号池在切换时可服务）。

## 0.6.118 (2026-11-30)

### English

- **Fix(mcp, goal): agy can complete a goal through the reverse MCP bridge again (merges PR #242 by @hssqz).** DSH's goal tools are authorized by four things at once: the exact live agent, `status === 'running'`, the agent being the *current initiator* of an `AsyncLocalStorage` boundary, and an open model turn. A reverse MCP call arrives on an HTTP server callback, outside that async chain, so `update_goal` / `get_goal` / `create_goal` were rejected with "goal tools require the exact live calling agent inside its active driver" — agy could start a goal but never finish one. A bridge step now captures the boundary re-entry when it is created *inside that agent's own driver* and re-checks, on every entry, that the call is not aborted and that the session still resolves to the same live agent; a boundary that cannot be verified is never minted, and legacy header-only calls never get one. The goal tool keeps every check of its own, so attribution alone still authorizes nothing.
- **Fix(goal): the turn end no longer overwrites a goal that was transitioned mid-turn.** With `update_goal` reachable during the turn, the mapper's synthetic completion at turn end would have fired again — a duplicate `call_id`, or a completed goal resurrected. It now re-reads the live goal: a goal already completed or blocked ends the turn quietly, and one edited mid-turn is completed with its fresh revision.
- **Hardening (review follow-up): a disposed agents registry degrades instead of failing.** `currentInitiator()` throws once the agents service is torn down, and the boundary capture read it inline on a path that never touched the service before. Both reads are defensive now: no verifiable boundary means no boundary, and the step is still issued.

### 中文

- **修复(mcp / goal)：agy 又能通过反向 MCP 桥完成目标了（合并 PR #242，作者 @hssqz）。** DSH 的目标工具要同时满足四个条件才被授权：确切的活 Agent、`status === 'running'`、该 Agent 是 `AsyncLocalStorage` 边界当前的发起者、以及回合仍处于打开状态。反向 MCP 调用来自 HTTP 服务的回调，在这条异步链之外，于是 `update_goal` / `get_goal` / `create_goal` 一律被拒（“goal tools require the exact live calling agent inside its active driver”）——agy 能开一个目标，却永远完成不了。现在桥接步骤只会在**该 Agent 自己的驱动作用域内**创建时捕获边界重入，并在每次进入前复查：调用未被中止、会话仍解析到同一个活 Agent；无法验证的边界一律不建立，只有 legacy 头部的调用永远拿不到边界。目标工具自身的全部校验保持不变，所以仅有归属并不授予任何权限。
- **修复(goal)：回合结束时不再覆盖回合中已被切换的目标。** 当 `update_goal` 在回合中可达时，映射器在回合末的合成完成调用会再发一次——重复的 `call_id`，或把已完成的目标复活。现在它会重新读取实时目标：已完成或已阻塞的目标安静收尾，回合中被编辑过的则用最新修订完成。
- **加固（审阅后续）：agents 服务被释放时退化为“无边界”，而不是让步骤失败。** `currentInitiator()` 在服务被销毁后会抛异常，而边界捕获是在一条此前从不接触该服务的路径上内联调用它的。现在两处读取都有防护：验证不了边界就不建立边界，步骤照常签发。

## 0.6.117 (2026-11-30)

### English

- **Fix(commands): the `/a*` shortcuts now explain a non-Antigravity session instead of repeating a terse error (fixes #241).** DSH's `CommandDefinition` has no per-session visibility hook, so the catalog is registered globally and a user running another provider sees the entries in every session. When invoked there, the provider guard now returns a structured multi-line card: it names the current provider, states that nothing was executed, gives the exact switch-to-Antigravity-and-retry step, and points out that `/agy ...` works in every session. The README command table documents the prerequisite.

### 中文

- **修复(命令)：`/a*` 快捷命令在非 Antigravity 会话中改为给出完整说明，而不是重复一句简短报错（修复 #241）。** DSH 的 `CommandDefinition` 没有按会话过滤菜单的钩子，因此命令目录是全局注册的，使用其他 provider 的会话也会看到这些入口。现在在那种会话里调用时，provider 守卫会返回一张结构化的多行说明卡：写明当前 provider、明确「未执行任何操作」、给出切换到 Antigravity 后重发的具体步骤，并说明 `/agy ...` 在所有会话都可用。README 的命令表补充了这一前置条件。

## 0.6.116 (2026-11-29)

### English

- **Refactor: `RunRegistry` lives in `host/run-registry.ts`.** `host/recording.ts` sat at the line budget with two responsibilities in it: `RunRecording`, the event log of one run, and `RunRegistry`, the bookkeeping across runs — which runs are kept for continuation spans, which are pinned while a span drives them, and when one is evicted. The registry is its own module now; importers take it from there rather than through a re-export that would have closed a dependency cycle. An unused `FullArgsResolver` type goes. No behaviour change.

### 中文

- **重构：`RunRegistry` 移入 `host/run-registry.ts`。** `host/recording.ts` 贴着行数预算，里面是两个职责：`RunRecording`（单次运行的事件日志）与 `RunRegistry`（跨运行的登记——哪些运行留给续跑片段、哪些在片段驱动期间被固定、何时淘汰）。登记簿现在是独立模块；引用方直接从它导入，而不是经由一个会闭合依赖环的再导出。顺带删除一个已无人引用的 `FullArgsResolver` 类型。无行为变化。

## 0.6.115 (2026-11-29)

### English

- **Fix(auth): a consent URL printed on stderr no longer crashes the DSH host (merges PR #240 by @xiaobaifly7).** The sign-in probe handed agy's raw stderr `Buffer` straight to `extractAuthUrl()`, which calls `text.match()` — an uncaught `TypeError: text.match is not a function` that took the whole host down. It hit precisely when the user was signed out and needed the link, because that is when agy prints `Authentication required. Please visit the URL to log in:` on stderr. stderr is now decoded into complete lines with the console's encoding — which also keeps a URL split across pipe chunks from being cut in half — flushed at EOF for a line without a final newline, and a superseded probe can no longer capture the URL of a newer login flow. Verified against the previous code: five of the six new cases fail there with exactly that error.

### 中文

- **修复(认证)：打印在 stderr 上的授权链接不再让 DSH 宿主崩溃（合并 PR #240，作者 @xiaobaifly7）。** 登录探测把 agy 的原始 stderr `Buffer` 直接交给 `extractAuthUrl()`，而后者调用 `text.match()`——一个未捕获的 `TypeError: text.match is not a function`，会让整个宿主进程退出。它恰恰在用户已登出、最需要这个链接的时候触发，因为 agy 正是在那种情况下把 `Authentication required. Please visit the URL to log in:` 打到 stderr。现在 stderr 会按控制台编码解码成完整的行——顺带避免了链接被管道块边界截断——没有结尾换行的行在 EOF 时补齐，并且被取代的旧探测进程不能再抢走新登录流程的链接。已对着修复前的代码验证：六个新用例中有五个在那里以同样的错误失败。

## 0.6.114 (2026-11-29)

### English

- **Perf(client): eliminate scroll jank in both historical conversations and the Antigravity console.**
  - **Compositor-thread scrolling & zero wildcard invalidation**: `Modal` now blocks wheel/touch chaining locally on a sibling backdrop scrim (`.agy-modal-scrim`) and `.agy-modal-head` instead of attaching non-passive listeners to `document`, restoring native compositor-thread scrolling inside `.agy-modal-body`. `scroll-guard` only toggles `html.agy-scrolling` while a console/overlay or Settings view is mounted (timeline scrolls touch zero root classes), `modal-css.ts` narrows the pause selector to explicit animated/transitioned classes instead of `*`, and `embed.ts`'s `themeObserver` skips `getComputedStyle(<html>)` when 0 embeds exist or only transient scroll/modal classes flip (real theme changes coalesce on `requestAnimationFrame`).
  - **Timeline virtualizer & console CPU relief**: six `document.body` DOM scanners (`reasoning`, `images/scanner`, `embed`, `mermaid`, `decisions`, `compaction`) now share one interaction-locked `MutationObserver` (`dom-observer.ts`) with staggered `onScrollSettle` delays (`60`–`240 ms`); `installSettingsNavIcon` ignores conversation-scroller mutations, checks `isScrollActive()`, and debounces at `150 ms`; `TranslateAction` subscribes selectively (`useStatusSelector`), skips hidden/scrolled-past probes, and reuses a bounded 60s probe cache; `orchestration/seats` scopes notifications per `run` and defers mid-scroll fetches; `status.ts` skips duplicate serialization by ETag and persists `localStorage` on idle frames; `AccountsPanel` defers model-row computation on collapsed cards; `/plugins/agy-link/orchestration` and its client store add ETag/`304`, `document.hidden` throttling, JSON deduplication, and scroll-idle emission.
- **Fix(quota,acp): detect authoritative subscription tiers from ACP `_meta.antigravity.tier`.** On `agy 1.5.15+`, `/usage` and Cloud Code quota endpoints omit subscription tiers so Pro and Google family-group Ultra accounts look identical by quota shape alone. The bridge now captures `_meta.antigravity.tier` (`Ultra`/`Pro`/`Free`/`Enterprise`) passively during ACP sessions and actively via a lightweight non-interactive `agy acp` probe (`src/host/agy-acp-tier.ts`) during quota refresh without triggering browser login or letting heuristic shape guesses overwrite authoritative tiers.
- **Fix(credentials): permanently protect non-consumer / GCP Pay-as-you-go credentials and tighten idle slot recovery.** Credentials carrying non-consumer `auth_method` values or non-empty `project_id` / `wif_provider` (e.g. Antigravity Desktop GCP Pay-as-you-go, Business, Enterprise) are never adopted or overwritten on any consumer write/lease path even when `respectExternalSignIn` is `false` (falling back to SSH-isolated pool accounts cleanly); `recoverPrimarySlotAt()` now only reclaims credentials matching a tracked plugin fingerprint or isolated secondary account token so external or non-consumer logins stay intact; `DSH_AGY_RESPECT_EXTERNAL_SIGN_IN` is wired consistently across oneshot, warmup, and slot-reinstall callers.

### 中文

- **性能(客户端)：彻底优化历史会话与 Antigravity 管理页的滚动卡顿。**
  - **恢复合成线程滚动与消除全子树样式回流**：`Modal` 不再在 `document` 上挂载非 passive `wheel`/`touchmove` 捕获监听，改为仅在同级全屏遮罩 `.agy-modal-scrim` 与头部 `.agy-modal-head` 局部阻断穿透，恢复 `.agy-modal-body` 内部 Chromium GPU 合成线程平滑滚动；`scroll-guard` 仅在控制台/设置页挂载期间才在 `<html>` 上切换 `agy-scrolling`（历史会话滚动零触发），并将 `modal-css.ts` 暂停规则从 `*` 通配收窄为显式动画/过渡类；`embed.ts` `themeObserver` 在无嵌入 iframe 或仅切换 `agy-scrolling`/`agy-modal-open` 时跳过 `getComputedStyle(<html>)`，真实主题变更经 `requestAnimationFrame` 合并同步。
  - **合并监听、消除 HTTP/重渲染风暴与计算减负**：6 个聊天 DOM 增强器合并为单一共享 `document.body` `MutationObserver`（`dom-observer.ts`），入口先判 `isInteractionLocked()` 再错峰补偿扫描（`60`–`240 ms`）；`icons.ts` 忽略会话容器变更并改用 `isScrollActive()` + 150ms 防抖；`TranslateAction` 按 `showTranslateAction` 精确订阅、隐藏/未停稳滑过不发请求并保留 60s 探测缓存；`orchestration/seats` 按 `run` 作用域精确通知、空表 30s 退避并延迟滚动中拉取；`status.ts` 凭 ETag 跳过重复全量序列化并空闲异步写盘 `localStorage`；`AccountsPanel` 对未展开账号跳过子模型列表构建；`/orchestration` 路由与客户端状态加入 ETag/`304`、后台休眠、JSON 去重与滚动后延迟通知。
- **修复(配额 / acp)：从 ACP `_meta.antigravity.tier` 识别权威订阅等级（修复 Google 家庭组 Ultra 账号误判为 Pro）。** `agy 1.5.15+` 的 `/usage` 与配额接口不再返回订阅等级，仅看配额分组无法区分 Pro 与 Ultra。现在插件会在 ACP 对话中被动捕获并在配额同步时通过轻量非交互 `agy acp` 探测（`src/host/agy-acp-tier.ts`，不弹浏览器认证）获取权威 `_meta.antigravity.tier`，且不再被配额形状猜测覆盖回 Pro。
- **修复(凭据)：常驻保护非消费者 / GCP Pay-as-you-go 凭据并收紧空闲回收边界。** 带有非 `'consumer'` `auth_method` 或非空 `project_id` / `wif_provider` 的凭据在所有消费者写入与租约路径上永远受保护（即使 `respectExternalSignIn: false` 也不被踢回 Google AI Pro，DSH 自动走 SSH 隔离辅账号）；`recoverPrimarySlotAt()` 仅回收插件曾写入的已知辅账号残余凭据，绝不覆盖外部独立登录或非消费者会话；补全 `DSH_AGY_RESPECT_EXTERNAL_SIGN_IN` 环境变量与 `oneshot`/`warmup`/重装路径一致性。

## 0.6.113 (2026-11-28)

### English

- **Feat(ask): agy's questions are asked through DSH's native question card (issue #236).** Over ACP, agy parks an `ask_question` and ends the turn. The bridge used to show it as a generic tool card plus plain text, and the answer only reached agy if the user typed it as the next message. When `ask_user_question` is reachable — directly, or inside the PTC tools SDK — the turn now ends on DSH's own question card with agy's questions, and the answer returns as that call's tool result, which agy receives as its next prompt and resolves as the pending answer (as readable `Q` / `A` lines, not the host's result JSON). A question the host timed out on, or a call that failed, ends the hop without calling agy: the card stays answerable and a later reply is an ordinary user message. A skipped question forwards agy's own words for it, `User Skipped`. Auxiliary calls never ask, and without the host tool — or on the `cli` transport, where agy auto-answers — nothing changes.
- **Refactor: one `BridgeToolSupport` per hop, and the text pipeline leaves the mapper.** The goal, plan and question bridges share their reachability rules and call shape in `host/host-tools.ts`; the adapter resolves them once and passes one object instead of threading two positional parameters through every span call. EventMapper's assistant-text post-processing moved to `mapper/text-format.ts` to keep the mapper under the line budget. No behaviour change outside the feature above.

### 中文

- **特性(提问)：agy 的提问通过 DSH 原生的提问卡片来问（issue #236）。** 在 ACP 传输下，agy 会挂起一个 `ask_question` 并结束回合。桥接此前把它显示为一张普通工具卡片加一段纯文本，用户只有把回答输入成下一条消息才能传到 agy。现在，只要能调到 `ask_user_question`——直接调用，或在 PTC 的 tools SDK 里——回合就在 DSH 自己的提问卡片上结束，带上 agy 的问题；回答作为这次调用的工具结果返回，agy 在下一跳收到它并据此解答挂起的问题（是可读的 `Q` / `A` 行，而不是宿主的结果 JSON）。宿主超时未答、或调用本身失败时，这一跳不调用 agy：卡片仍可作答，之后的回复是一条普通的用户消息。被跳过的问题，转发 agy 自己的说法 `User Skipped`。辅助调用绝不提问；调不到宿主工具时——以及在 `cli` 传输下，agy 会自动作答——一切照旧。
- **重构：每一跳一个 `BridgeToolSupport`，文本处理流水线移出映射器。** goal、plan、提问三个桥接在 `host/host-tools.ts` 共用可达性规则与调用形态；适配器解析一次、传一个对象，不再往每一处片段调用里穿两个位置参数。EventMapper 的助手文本后处理移到了 `mapper/text-format.ts`，让映射器留在行数预算之内。除上述特性外无行为变化。

## 0.6.112 (2026-11-28)

### English

- **Fix(acp): a transient upstream error no longer settles as a green reply (merges PR #238 by @franksong2702).** `agy acp` reports upstream 401 / 503 / 504 as one or two lines of assistant text followed by a normal end of turn — `⚠ UNAVAILABLE (code 503): …`. The bridge did not recognise them, so the turn came back green with the error prose standing in for the answer, and a mid-turn failure after tool calls leaked the same prose into the transcript. These banners are now recognised: a banner-only turn discards the broken process and falls back, a trailing one fails the turn cleanly without quarantining the account, and the banner text never reaches the transcript. A banner that agy streams in pieces is treated as one banner rather than having its tail read as a reply. Empty-stderr exits keep their diagnostics, and repeated error fragments are no longer duplicated.
- **Fix(pool, acp): deleting an account evicts its cached ACP processes; isolated tokens heal from `.bak` before a spawn (merges PR #239 by @franksong2702).** `deleteAccount` removed the account and its directory but never told the ACP process pool, so processes belonging to the deleted account stayed alive. They are now closed — live, retained and draining — as soon as the account is gone. And before `agy` is spawned for an isolated account, the token file is read through the credential reader, which restores it from the `.bak` when it is missing or corrupt; previously only the isolated Keychain was ensured.
- **Fix(auth): a genuine sign-out is AUTH, not NETWORK (merges PR #237 by @franksong2702).** `agy` prints `Print mode: silent auth failed` on every real sign-out too, and the network classifier matched that bare line. A real sign-out was therefore treated as a transport failure: no account rotation on shared-egress pools and no "auth required" mark. The line is byte-identical for a sign-out and for a Keychain validation that missed its window, as the classifier's own documentation says, so it cannot decide; the `keyringAuth:` lines in the log still identify a validation timeout as a transport failure.
- **Refactor: the quota-exhaustion rule lives in `domain/accounts/quota-exhaustion.ts`.** `host/pool.ts` went over the line budget once two of the fixes above landed in it. Which families a fresh snapshot shows as exhausted — and which the user already overrode — is now a pure function with a direct unit test; the pool manager keeps only the decision to advance its pointers. No behaviour change.

### 中文

- **修复(acp)：上游临时错误不再变成一条绿色回复（合并 PR #238，作者 @franksong2702）。** `agy acp` 会把上游的 401 / 503 / 504 当作一两行助手文本、再正常结束回合发回来——`⚠ UNAVAILABLE (code 503): …`。桥接此前认不出来，于是回合以绿色结束、错误提示顶替了回答；工具调用之后中途失败时，同样的文字还会漏进转录。现在这类横幅会被识别：只有横幅的回合丢弃坏掉的进程并回退，尾部横幅让回合干净地失败且不隔离账号，横幅文字不再进入转录。agy 分成多块发来的横幅会被当作一个横幅，而不是把尾巴当成回复。空 stderr 的退出保留诊断信息，重复的错误片段不再重复拼接。
- **修复(号池 / acp)：删除账号时清掉它缓存的 ACP 进程；隔离账号在启动前从 `.bak` 自愈令牌（合并 PR #239，作者 @franksong2702）。** `deleteAccount` 删除了账号和它的目录，却从没通知 ACP 进程池，属于该账号的进程一直活着。现在账号一删，这些进程（存活、保留、排空中的）立即关闭。为隔离账号启动 `agy` 之前，会通过凭据读取器读一次令牌文件，缺失或损坏时从 `.bak` 恢复；此前只确保了隔离钥匙串。
- **修复(认证)：真正的登出归为 AUTH，而不是 NETWORK（合并 PR #237，作者 @franksong2702）。** `agy` 在每次真正登出时也会打印 `Print mode: silent auth failed`，而网络错误判定会匹配这一行。于是真实的登出被当成传输故障：共享出口的号池不轮换账号、也不标记“需要认证”。这一行在“登出”和“钥匙串校验错过窗口”两种情况下逐字节相同——分类器自己的文档就是这么写的——所以它不能用来判定；日志里的 `keyringAuth:` 行仍能把校验超时识别为传输故障。
- **重构：配额耗尽规则移到 `domain/accounts/quota-exhaustion.ts`。** 上面两个修复落进 `host/pool.ts` 后，它超出了行数预算。“最新快照下哪些家族已耗尽、其中哪些用户已覆盖”现在是一个带直接单元测试的纯函数，号池管理器只保留推进指针的决策。无行为变化。

## 0.6.111 (2026-11-28)

### English

- **Feat(auth): `macFileAuthOnly`, an opt-in switch to run macOS on file-based credentials without touching the Keychain (merges PR #235 by @hssqz).** On macOS the bridge talks to the login Keychain through the `security` CLI when it installs, repairs and reads the primary token. On a locked or headless login keychain every one of those calls makes SecurityAgent prompt for the password — at boot and again on every quota poll. With the switch on, the four Keychain entry points, the boot-time token restore and the per-account Keychain fallback are skipped, and isolated pool accounts use their token files exclusively. Since the primary (system-HOME) account's token lives in that Keychain, it cannot be used in this mode: such accounts are disabled on boot and cannot be re-enabled, pinned or signed in while the switch is on. **Turning the switch off again does not re-enable them; re-enable them by hand.** Default off, so nothing changes unless it is set — via `DSH_AGY_MAC_FILE_AUTH_ONLY`, `runtime-overrides.json`, or `POST /plugins/agy-link/config`.

### 中文

- **特性(认证)：`macFileAuthOnly`——让 macOS 只用文件凭据、完全不碰钥匙串的开关（合并 PR #235，作者 @hssqz）。** 在 macOS 上，桥接安装、修复、读取主账号令牌时都要通过 `security` CLI 访问登录钥匙串。登录钥匙串被锁定或处于无人值守状态时，这些调用每一次都会让 SecurityAgent 弹出密码框——启动时一次，之后每次配额轮询又一次。开关打开后，四个钥匙串入口、启动时的令牌恢复、以及按账号的钥匙串回退全部跳过，隔离的号池账号只使用各自的令牌文件。主账号（系统 HOME）的令牌就在那个钥匙串里，这种模式下无法再用：这类账号会在启动时被禁用，开关打开期间也不能重新启用、置顶或登录。**关掉开关不会自动把它们恢复，需要手动重新启用。** 默认关闭，不设置就不改变任何行为——可通过 `DSH_AGY_MAC_FILE_AUTH_ONLY`、`runtime-overrides.json` 或 `POST /plugins/agy-link/config` 开启。

## 0.6.110 (2026-11-28)

### English

- **Fix(goal, plan): `/goal` completes and `/plan` exits under DSH's PTC preset (issue #233).** PTC exposes ONE direct tool, `run_code`; `update_goal` and `exit_plan_mode` exist only inside the tools SDK it renders into the system prompt. The bridge asked the direct tool list for them, concluded "unsupported" and never synthesised the completion — DSH kept dispatching `<goal_round>` (73 idle rounds observed) — and plan mode lost its read-only downgrade. Each host tool is now resolved three ways: **direct** when it is in the list, **through `run_code`** when the list is PTC's and the SDK's `ToolArgsMap` names it, otherwise unavailable (a direct call is rejected by the PTC executor). Under PTC the two bridge calls travel as a `run_code` program that calls the tool from the SDK and logs its JSON result — no top-level `return` (issue #103) — and keep their bridge call ids, so the continuation scans still recognise them.
- **Fix(goal): a second `/goal` in the same session starts working on its first round (issue #233).** With no chat message between two goals, the new goal's `<goal_round>` was scanned past and its first rounds read as the tail of the previous goal's completion — seven empty turns until round 8. A goal round now ends that scan.
- **Fix(client): the tool-card seat cache is bounded.** It kept one table per mirror run for as long as the window stayed open, while the host only keeps attribution for its last 16 runs. The cache now holds the same 16 and refetches an evicted run when one of its cards asks.

### 中文

- **修复(goal / plan)：DSH 的 PTC 预设下 `/goal` 能完成、`/plan` 能退出（issue #233）。** PTC 只把 `run_code` 一个工具暴露为可直接调用，`update_goal` 与 `exit_plan_mode` 只存在于渲染进系统提示词的 tools SDK 里。桥接此前只查"可直接调用的工具列表"，于是判定"不支持"，从不合成完成调用——DSH 便一轮轮派发 `<goal_round>`（实测空转 73 轮）——计划模式也丢失了只读降级。现在每个宿主工具有三种判定：在列表里为**直调**；列表是 PTC 的、且 SDK 的 `ToolArgsMap` 里声明了它，为**经 `run_code` 调用**；否则不可用（直接调用会被 PTC 执行器拒绝）。PTC 下这两个桥接调用以一段 `run_code` 程序发出，从 SDK 内部调用对应工具并打印其 JSON 结果——不使用顶层 `return`（issue #103）——并保留桥接调用 ID，续跑判定照旧认得它们。
- **修复(goal)：同一会话里的第二个 `/goal` 从第一轮就开始干活（issue #233）。** 两个目标之间没有聊天消息时，新目标的 `<goal_round>` 会被反向扫描跨过，其前几轮被当成上一个目标的收尾——空返回 7 轮，直到第 8 轮。现在目标回合会成为该扫描的边界。
- **修复(client)：工具卡片的席位缓存有上限。** 此前窗口开多久它就存多久（每次镜像运行一张表），而宿主只保留最近 16 次运行的归属。现在缓存同样只留 16 次，被淘汰的运行在卡片需要时重新取。

## 0.6.109 (2026-11-28)

### English

- **Security: result recovery refuses more credential stores.** The guard added in v0.6.107 covered env files, SSH keys and the AWS / CLI credentials, and missed other places logins conventionally live: the git credential store (`.git-credentials`), `gh`'s `hosts.yml`, gcloud's application default credentials, service-account JSON, a Firefox profile's `key4.db` / `logins.json` / `Login Data`, a GnuPG home, kube and docker config. They are matched by their own name or path — never by a bare word such as `config` — so an ordinary `hosts.yml` or `service-accounts.md` stays readable. Only the guard's coverage changes: for these files an empty tool result stays empty instead of being copied into the session log.

### 中文

- **安全：工具结果恢复拒绝更多凭据存放处。** v0.6.107 加的闸门覆盖了 env 文件、SSH 密钥与 AWS / CLI 凭据，但漏了其它常见登录存放处：git 的凭据库（`.git-credentials`）、`gh` 的 `hosts.yml`、gcloud 的应用默认凭据、服务账号 JSON、Firefox 配置目录里的 `key4.db` / `logins.json` / `Login Data`、GnuPG 目录、kube 与 docker 的配置。它们按各自的名字或路径匹配——绝不按 `config` 这样的单词——所以普通的 `hosts.yml` 或 `service-accounts.md` 照常可读。只有闸门的覆盖面变了：对这些文件，空的工具结果保持为空，而不是被复制进会话记录。

## 0.6.108 (2026-11-28)

### English

- **Perf(host): the stray-process sweep and `getConfig` no longer block the DSH host (issue #229).** On Windows the `agy acp` stray scan ran `powershell.exe Get-CimInstance` synchronously — ~950 ms of frozen event loop every 15 s (`/status`) and 60 s (eviction), stalling every plugin's RPC/SSE/UI at once. The scan now runs through the async table read in the background: callers get the previous observation immediately, concurrent callers share one in-flight scan, the pool's tracked pids are re-read **after** the table lands (an `agy acp` child spawned mid-scan is never mistaken for a stray), and a scan completing after `dispose()` only observes. Separately, `getConfig` re-read `runtime-overrides.json` and ~65 `DSH_AGY_*` env vars on every call (~660 ms in a 22 s host CPU profile); it is now cached for 2 s and invalidated the moment the host writes the overrides itself.
- **Fix(credentials): the WSL disk-token mirror honours `respectExternalSignIn` exactly like the Windows slot (issue #232).** v0.6.106 could overwrite an older but still valid external file-based sign-in under `~/.gemini/antigravity-cli/antigravity-oauth-token` even with the setting on. One predicate now serves both stores (`isExternalCredentialGrant`): a grant that is neither the saved primary's nor the one this plugin last installed is external, and a document without a refresh token is not a sign-in. The primary's own grant — including a revoked one — stays replaceable, so the WSL self-heal keeps working; an explicit refresh-token import still mirrors unconditionally.
- **Feat(acp): a turn that only waits on a one-shot agy `schedule` timer is released (issue #225).** On the ACP transport agy parks its cascade on the timer until it fires, so the DSH turn never ended, new user messages queued behind it, and the wake-up landed back inside the same turn (10-minute gaps, 45-minute single turns). Once the `schedule` call has completed, no foreground tool is open and the model has been quiet for **`scheduleReleaseSeconds`** (new setting, default 10, `0` = off), the prompt is cancelled on agy's side and resolved as `end_turn` with a visible `[定时巡检]` notice; the normal settle path re-arms the timer and the background wakeup opens a fresh turn when it fires. Armed only with `backgroundWakeup` on (without it there is no DSH-side wake-up, so the turn must stay open for agy's timer). Cron-only, failed and unfinished schedule calls never release; a running foreground tool blocks it; every new update restarts the quiet window.
- **Fix(client): one header entry for orchestration and live subagents; the 编排 page explains a host without its route.** v0.6.107 rendered the 编排 chip and the `● N` subagent pill side by side, both leading to the same page. On a host that can open the page the pill is gone: the 编排 chip is the single entry and carries the live running count from `/status.subagents`, so it stays informative even before the `/orchestration` snapshot exists (hosts without a right Sidebar keep the pill and its popover). The page also stops spinning on `正在读取编排状态…` forever when the host lacks the route — typically a DSH process started before the plugin was updated: after three failed first loads it says why, points at a restart, and offers 重试.
- **Fix(mcp,discovery): nested schema prose is dropped before descriptions are stubbed; several new conversation dbs are no longer guessed apart (issue #215).** `prepareMcpTools` gains a stage between stripping `title`s and truncating descriptions: every nested schema node loses `description`/`title` while the tool description, the top-level description, and each parameter's name/type/enum/`required`/`default` stay. A 194-tool SDK spends most of its bytes on per-property prose, so this recovers far more of the 18,000-token budget than turning every description into a stub — and still drops no tool. `diffConversations` now returns `conversationId: null` when more than one new db appeared: concurrent runs on one HOME used to bind a session to whichever neighbour's db had the newest mtime. (The other two items of #215 — the `defer_execute_tool` retry and non-JSON bridge error passthrough — shipped in v0.6.98.)
- **Merged PR #231 (by @ZhangjiaxinGZS): the latest user request is preserved when forwarding large PTC system prompts.** With `forwardSystemPrompt` on, a resumed conversation prepends the same system instructions, tool declarations and plugin snapshots to every request — a 194-tool SDK alone measured 193,772 bytes — and once the prompt crossed agy's single-message limit the user's actual question at the end could vanish. The live request is now reserved before the prefix is composed; an oversized SDK goes into a read-only context-transfer file with a short index, and per-source snapshot hashes on the binding make identical context cost zero prefix bytes on resume.
- **Merged PR #230 follow-up (by @elexstra): a blank status notice no longer puts an empty chunk in the transcript.** Auxiliary calls and slow self-heals hand `awaitWithNotices()` no pool wait to report; that tick used to yield a `'\n'`-only reasoning delta. The chunk is skipped, the cadence kept.

### 中文

- **性能(宿主)：残留进程扫描与 `getConfig` 不再阻塞 DSH 宿主（issue #229）。** Windows 上残留 `agy acp` 扫描同步执行 `powershell.exe Get-CimInstance`——每 15 秒（`/status`）与每 60 秒（空闲淘汰）各冻结事件循环约 950ms，所有插件的 RPC/SSE/UI 一起卡顿。现在扫描走异步读表在后台运行：调用方立即拿到上一次观测，并发调用共享同一次在途扫描，池的跟踪 pid 集合在**读表落地之后**才求值（扫描期间新拉起的 `agy acp` 子进程绝不会被误判为残留），`dispose()` 之后才落地的扫描只观测不杀。另外 `getConfig` 过去每次调用都重读 `runtime-overrides.json` 与约 65 个 `DSH_AGY_*` 环境变量（22 秒宿主 CPU profile 里约 660ms）；现在缓存 2 秒，宿主自己写入覆盖文件时立即失效。
- **修复(凭据)：WSL 磁盘令牌镜像与 Windows 槽位一样遵守 `respectExternalSignIn`（issue #232）。** v0.6.106 在开启该设置时仍可能覆写 `~/.gemini/antigravity-cli/antigravity-oauth-token` 里更旧但仍然有效的外部文件态登录。现在两个存储共用一个判据（`isExternalCredentialGrant`）：既不等于保存的主账号授权、也不等于插件上次安装的授权即为外部；没有 `refresh_token` 的文档不算登录。主账号自己的授权——包括已吊销的——始终可覆写，WSL 自愈不受影响；显式导入 refresh token 仍无条件镜像。
- **特性(ACP)：只在等待一次性 agy `schedule` 定时器的回合会被释放（issue #225）。** ACP 通道下 agy 会把自己的级联停驻在定时器上直到到点，于是 DSH 回合永不结束、用户的新消息只能排队，到点通知还落回同一回合（10 分钟一格、单回合 45 分钟）。`schedule` 调用完成、没有前台工具在跑且模型静默满 **`scheduleReleaseSeconds`**（新设置，默认 10，`0` 关闭）后，本次 prompt 在 agy 侧被取消并以 `end_turn` 结束，会话里可见一条 `[定时巡检]` 提示；随后正常结算链路重新挂起定时器，后台唤醒到点开启新回合。仅在 `backgroundWakeup` 开启时武装（关闭时没有 DSH 侧唤醒，回合必须为 agy 的定时器保持打开）。cron-only、失败与未完成的 schedule 调用一律不释放；前台工具在跑则阻止释放；任何新更新都会重新计时。
- **修复(客户端)：表头只保留一个编排/子代理入口；编排页在宿主缺路由时说明原因而不是永久转圈。** v0.6.107 把「编排」与「● N」子代理胶囊并排渲染，两者指向同一页。在能打开编排页的宿主上胶囊消失：「编排」是唯一入口，运行计数改取 `/status.subagents` 的实时数字，即便 `/orchestration` 快照尚不存在也能显示（没有右侧栏的宿主保留胶囊与弹层）。当宿主缺该路由——典型是 DSH 进程在插件更新前就启动了——页面不再永远停在「正在读取编排状态…」：首次加载连续失败三次后说明原因、提示重启并提供「重试」。
- **修复(MCP,发现)：先剥离嵌套 schema 散文再截断描述；同时出现多个新会话库时不再猜测（issue #215）。** `prepareMcpTools` 在剥离 `title` 与截断描述之间新增一个阶段：所有嵌套 schema 节点去掉 `description`/`title`，工具描述、顶层描述与每个参数的 name/type/enum/`required`/`default` 全部保留。一个 194 工具的 SDK 绝大多数字节都是属性级散文，这一步找回的 18,000 token 预算远多于把所有描述截成残句——而且依然不丢任何工具。`diffConversations` 在新增库多于一个时返回 `conversationId: null`：同一 HOME 上的并发运行过去会把会话绑到 mtime 最新的那个邻居的库上。（#215 的另外两项——`defer_execute_tool` 重试与非 JSON 桥接错误透传——已在 v0.6.98 发布。）
- **合并 PR #231（作者 @ZhangjiaxinGZS）：转发大型 PTC 系统提示词时保住最新的用户请求。** 开启 `forwardSystemPrompt` 后，续接的会话会在每个请求前重复注入同一份系统指令、工具声明与插件快照——仅一个 194 工具的 SDK 就实测 193,772 字节——一旦提示词超过 agy 的单消息上限，末尾用户真正的问题就可能消失。现在先为本次实时请求预留空间再组装前缀；过大的 SDK 放入只读的上下文交接文件并附短索引，绑定上的逐来源快照哈希让相同上下文在续接时零前缀字节。
- **合并 PR #230 后续（作者 @elexstra）：空白状态提示不再往会话里塞空块。** 辅助调用与慢速自愈不会给 `awaitWithNotices()` 任何号池等待可报；过去这一拍会产出一个只含 `'\n'` 的 reasoning 增量。现在跳过该块、保留节奏。

## 0.6.107 (2026-11-28)

### English

- **Feat(orchestration): agy's Orchestrator is visible in DSH (merges PR #227 by @HUANGsir-JH).** agy runs two seats in one conversation — a planner and an executor — and switches between them mid-turn, which the ACP stream says nothing about; DSH used to show one flat run of identical tool cards. There is now an **Orchestration page** that follows a turn across planner, executor and sub-agents: who is speaking, the plan and the agent's own checklist (rendered as Markdown), live background-task logs, and which seat spends the tokens. Tool cards carry seat chips, and the context ring shows the window the model was actually started with.
  - **The advertised context window is now truthful where no preference was expressed.** The bridge learns each model's real window from ACP `usage_update.size` and uses it instead of the one number shipped for every agy model — which also moves DSH's compaction threshold for that model. **Precedence: a `contextWindowDefault` you set yourself > the window learned for the model > the shipped default.** The PR as submitted let a learned window replace the setting; that was fixed before merging, because the documented workaround for the byte-level truncation of issue #223 is exactly such a setting.
- **Fix(tool cards): bridged and ACP tool results show what the tool returned (merges PR #226 by @HUANGsir-JH).** agy's detached background-task logs no longer pose as thinking — they used to cut the reply's text block at every burst and split its Markdown mid-sentence (121 times in one recorded turn); both transports share one filter, and old recordings are guarded too. The content ACP actually sends is rendered (text, diff, terminal, resource links). When a `read_file` result is empty and agy's conversation database is gone, the card is answered from the file agy itself read (regular files up to 2 MiB, never binary, capped). Results of bridged MCP tools are rendered as the JSON they return instead of an opaque envelope.
- **Security: the mirror never fills an empty tool result from a credential file.** Since v0.6.105 an empty `read_file` result was recovered from agy's conversation database, and PR #226 added the file itself as a last resort — both for **any** file. A read of `.env`, an SSH key or `~/.aws/credentials` therefore landed in DSH's session log, where before it stayed only in agy's own storage, and session history can be replayed to another vendor when the model is switched. Both recovery paths now stop at a credential file (the media routes' list, plus files that are credentials by convention), so the card stays empty as it did before recovery existed. `credentials.ts` is source and stays readable; `credentials.json` is not.
- **Fix(pool): importing a refresh token uses the configured proxy (merges PR #228 by @raj601822-debug).** The import route only honoured a `proxyUrl` sent in the request, and the panel leaves that field empty by default — so the token exchange went out direct and failed on every restricted network although the plugin was configured with a working proxy. It now applies the same chain as the add-account route: request body → configured proxy → system proxy.
- **Refactor: session-binding resolution lives in `prompt-binding.ts`.** Which agy conversation a hop continues, and when that binding is dropped on a model switch or a compaction, is a responsibility of its own, separate from assembling prompt text; `prompt.ts` goes from 578 to 420 lines. No behaviour change.
- **Fix(pool): a temporarily drained pool waits for its reset instead of failing the whole turn in 63 ms.** Session `session-4735db50` turn 257 (2026-11-27): the only enabled account's 5h window sat at `remainingFraction=0.04` with `resetTime` 665s away, the low-quota guard benched it (correct — `LOW_QUOTA_5H` is the safety boundary), and `selectSessionAccount()` only waited when the reset was within **20s**. The step died 63ms in with `AGY_ERROR` and produced no assistant turn at all, while the same account served the next turns 11 minutes later without re-login. The wait now follows `poolResetWaitMs` (default `900000` = 15 minutes, `0` restores the old fail-fast): with a finite countdown, the call sleeps to the reset (abort-aware — Stop cancels, nothing is spawned), re-picks the account, and only then gives up; a reset beyond the cap still fails fast and now appends `The reset is beyond the Ns wait cap (poolResetWaitMs); raise the cap to outlast it.` Auxiliary calls (title / compaction / translation) never park on the wait. The wait is visible in the transcript (`[agy] Antigravity pool is drained: waiting for the next quota/cooldown reset (~Ns left, cap Ms, waited Xs)…`, 20s → 40s → 80s → 120s cadence) and logs one WARN per session, so a long wait no longer looks like a freeze. Anchors: `src/provider/account-selection.ts` (`waitForPoolReset`), `src/host/adapter.ts`, `.spec/quota-and-risk-control.md`, `test/provider/pool-reset-wait.test.ts`.

### 中文

- **特性(编排)：在 DSH 里看见 agy 的 Orchestrator（合并 PR #227，作者 @HUANGsir-JH）。** agy 在一个会话里跑两个席位——规划者与执行者——并在回合中途切换，而 ACP 流对此只字不提；DSH 过去只显示一串一模一样的工具卡片。现在有一个**编排页面**，跟着一个回合走过规划者、执行者与子代理：谁在说话、计划与代理自己的检查清单（按 Markdown 渲染）、后台任务的实时日志，以及哪个席位在消耗 token。工具卡片带席位标签，上下文环显示模型实际启动时的窗口。
  - **在没有表达偏好的地方，申报的上下文窗口从此是真实的。** 桥接从 ACP 的 `usage_update.size` 学习每个模型的真实窗口，并用它取代"所有 agy 模型共用一个数"的出厂默认——这也会改变 DSH 对该模型的压缩时机。**优先级：用户自己设的 `contextWindowDefault` > 为该模型学到的窗口 > 出厂默认。** PR 原样提交时学到的值会覆盖用户设置，合并前已修正——因为 issue #223 字节级截断的文档化缓解办法恰恰就是这样一个设置。
- **修复(工具卡片)：桥接与 ACP 的工具结果显示工具真正返回的内容（合并 PR #226，作者 @HUANGsir-JH）。** agy 的分离后台任务日志不再冒充思考——它们过去每来一批就把回复的文本块切断、把 Markdown 从句子中间劈开（一次录制里 121 次）；两种传输通道共用一个过滤器，旧录制也有兼容守卫。ACP 实际发送的内容会被渲染（文本、diff、终端、资源链接）。当 `read_file` 结果为空、且 agy 的会话数据库已不在时，卡片由 agy 自己读过的那个文件来回答（仅限 2 MiB 以内的普通文件，拒绝二进制，有封顶）。桥接 MCP 工具的结果按其返回的 JSON 渲染，而不是一个不透明的信封。
- **安全：镜像绝不从凭据文件里填补空的工具结果。** 自 v0.6.105 起，空的 `read_file` 结果会从 agy 的会话数据库找回，PR #226 又加了"直接读文件"作为最后手段——两者对**任何**文件都生效。于是读取 `.env`、SSH 私钥或 `~/.aws/credentials` 的内容进了 DSH 的会话记录（以前只存在于 agy 自己的存储里），而会话历史在切换模型时可能被重放给另一家提供商。两条恢复路径现在都在凭据文件前停下（媒体路由的清单，加上按惯例即凭据的文件），卡片保持为空，与恢复功能出现之前一样。`credentials.ts` 是源码，照常可读；`credentials.json` 不是。
- **修复(号池)：导入 refresh token 时使用已配置的代理（合并 PR #228，作者 @raj601822-debug）。** 导入路由只认请求里带的 `proxyUrl`，而面板默认不填这个字段——于是换取 token 的请求直接出去，在任何受限网络上都失败，尽管插件配了可用的代理。现在它与"新增账号"路由用同一条回退链：请求体 → 已配置代理 → 系统代理。
- **重构：会话绑定解析移入 `prompt-binding.ts`。** "这一跳延续哪个 agy 会话、何时因切换模型或压缩而丢弃绑定"是一项独立于提示词组装的职责；`prompt.ts` 从 578 行降到 420 行。无行为变化。
- **修复(号池)：暂时耗尽的号池会等到 reset 再跑，而不是在 63ms 内打死整轮。** 会话 `session-4735db50` 第 257 轮（2026-11-27）：唯一启用账号的 5h 窗口只剩 `remainingFraction=0.04`、`resetTime` 在 665 秒之后，低配额守卫把它 bench 掉（这是对的——`LOW_QUOTA_5H` 是安全边界），而 `selectSessionAccount()` 只在 reset **20 秒内**才肯等。于是 step 开始 63ms 就以 `AGY_ERROR` 结束，没有任何 assistant 输出；同一个账号 11 分钟后没有重新登录就正常服务了后续轮次。现在等待上限改为 `poolResetWaitMs`（默认 `900000` = 15 分钟，`0` 恢复旧的立即失败）：倒计时有限时睡到 reset（可被 Stop 中止，中止则不 spawn），重新选号后才放弃；超过上限的 reset 仍然立即失败，并在错误里追加 `The reset is beyond the Ns wait cap (poolResetWaitMs); raise the cap to outlast it.`。辅助调用（标题 / 压缩 / 翻译）不占这段等待。等待在会话里可见（`[agy] 号池暂时耗尽：正在等待配额/冷却重置（剩余约 Ns，最多等 Ms，已等 Xs）…`，节奏 20s → 40s → 80s → 120s），并按会话记一条 WARN，长时间等待不再像卡死。锚点：`src/provider/account-selection.ts`（`waitForPoolReset`）、`src/host/adapter.ts`、`.spec/quota-and-risk-control.md`、`test/provider/pool-reset-wait.test.ts`。

## 0.6.106 (2026-11-28)

### English

- **Fix(auth): sync Windows WSL disk tokens and discard/heal unauthenticated ACP processes for all accounts (primary & isolated).**
  - **Windows WSL UNC `cwd` credential drift:** on Windows, when a session opens under a `\\wsl.localhost\...` / `\\wsl$\...` working directory (`isWslUncPath`), `agy` switches from Windows Credential Manager to the file-based token (`~/.gemini/antigravity-cli/antigravity-oauth-token`). `syncPrimaryDiskToken` and `syncPrimaryDiskTokenFile` now keep the primary disk token synchronized on OAuth login, refresh-token import, credential-slot activation/reinstall, and `win32` pre-flight spawns, and `persistRefreshedToken` now overwrites stale/revoked-grant primary disk files on `win32` (preserving `.bak` hygiene) while leaving non-Windows and isolated cross-grant guards intact.
  - **Isolated multi-account protection:** `prepareAccountTokenForSpawn` (using a 5-minute refresh safety window) runs for every account before ACP and CLI `-p` runs, repairing/unwrapping `go-keyring-base64:` tokens and restoring valid `.bak` payloads when needed (`ensureIsolatedDiskTokenClean`), while `secondaryLease` normalizes persisted disk tokens (`normalizeCredentialJsonForDisk`) upon release.
  - **Zero zombie unauthenticated ACP processes & one-shot auth self-heal:** `AcpProcess.restoreSession` immediately rethrows auth RPC errors (`auth_required`/`invalid_grant`) instead of cascading into `session/load` and `session/new`, `runAcpAttempt` discards failed/unauthenticated ACP processes and retries once via `healAcpAuthOnce` for both primary and isolated accounts, `AcpSessionPool` separates Windows WSL UNC keys (`|wsl`), and `PoolAuthFlow` invokes `evictAccount` after re-authentication or refresh-token import.

### 中文

- **修复(认证)：同步 Windows WSL 磁盘凭据，并为所有账号（主账号与隔离多账号）清理与自愈未认证的 ACP 进程。**
  - **Windows WSL UNC 工作目录凭据漂移：** 在 Windows 上，当会话以 `\\wsl.localhost\...` / `\\wsl$\...` 路径启动时（`isWslUncPath`），`agy` 会从 Windows 凭据管理器回退到磁盘文件（`~/.gemini/antigravity-cli/antigravity-oauth-token`）。现在 `syncPrimaryDiskToken` 与 `syncPrimaryDiskTokenFile` 会在 OAuth 登录、refresh token 导入、凭据槽激活/重装以及 `win32` 启动前预检时同步主账号磁盘文件；`persistRefreshedToken` 在 `win32` 主账号遇到已吊销旧授权文件时会直接覆写（并维护 `.bak` 备份），同时保持非 Windows 及隔离账号的跨授权保护规则不变。
  - **隔离多账号保护：** `prepareAccountTokenForSpawn`（采用 5 分钟提前刷新窗口）现在在所有账号的 ACP 与 CLI `-p` 运行前统一生效，自动修剪/解包 `go-keyring-base64:` 并通过 `ensureIsolatedDiskTokenClean` 从有效 `.bak` 恢复异常文件；`secondaryLease` 归还时也会通过 `normalizeCredentialJsonForDisk` 规范化写回磁盘。
  - **消除未认证僵尸 ACP 进程并支持一次自愈：** `AcpProcess.restoreSession` 遇到 `auth_required`/`invalid_grant` 立即向外抛出而不继续级联 `session/load`/`session/new`；`runAcpAttempt` 遇到启动前认证失败立即丢弃失效 ACP 进程并通过 `healAcpAuthOnce` 对主账号与隔离账号统一尝试一次自愈重连；`AcpSessionPool` 将 Windows WSL UNC 会话隔离到 `|wsl` 进程池键；`PoolAuthFlow` 在重新登录或导入 refresh token 后通过 `evictAccount` 清理旧进程。

## 0.6.105 (2026-11-27)

### English

- **Fix(tool cards): tool cards show what the tool actually returned (first commit of PR #224 by @HUANGsir-JH, cherry-picked as `ac2b62b`).** Four problems reproduced on real sessions:
  - every completed step was wrapped in agy's status envelope, so a command card previewed `Created At: 2026-11-26T…` instead of the command's first output line. The envelope is now stripped for display (leading header lines only — a command whose own output contains `Created At: …` keeps it), with the exit code and any truncation surfaced as notes;
  - `read_file` came back with an **empty** result over ACP (the stream carries no content), so Read cards said `(no output)`. When the stream result is empty for a tool agy is known to strip, the mirror now recovers the recorded result from agy's conversation database — only then, capped at 12,000 characters, and never failing a turn if the database cannot be read;
  - the `[agy tool running: …]` note was written into the **reasoning** block for every tool call (121 times in one recorded session), stored as model thinking and replayed to the model on every later turn. It is gone: DSH already renders the running span itself.
  - The read gutter (`N: ` line numbers) is removed from cards, and only when the numbering is genuinely consecutive.
  - The rest of PR #224 (the Orchestrator page, about 2,700 lines) is still open: it needs a rebase onto the ACP changes of v0.6.104.
- **Note on v0.6.104:** it is now on npm as well; its release had been tagged but not published.

### 中文

- **修复(工具卡片)：卡片显示工具真正返回的内容（PR #224 的第一个提交，作者 @HUANGsir-JH，拣选自 `ac2b62b`）。** 真实会话里复现的四个问题：
  - 每个完成的步骤都被 agy 的状态信封包着，命令卡片的预览显示的是 `Created At: 2026-11-26T…` 而不是命令的第一行输出。现在显示时会剥掉信封（只剥离开头的头部行——命令自己的输出里出现 `Created At: …` 会保留），退出码与截断信息作为附注保留；
  - ACP 下 `read_file` 的结果是**空的**（流里不带内容），Read 卡片显示“(no output)”。当流里结果为空、且属于 agy 已知会清空内容的工具时，镜像会从 agy 的会话数据库里找回记录的结果——仅限这种情况，封顶 12,000 字符，数据库读不到也绝不会让回合失败；
  - 每次工具调用都会往**思考**块里写一条 `[agy tool running: …]`（一次录制会话里出现 121 次），被存成模型思考、之后每一回合都重放给模型。现已移除：DSH 自己会渲染运行中的状态。
  - 卡片里去掉了读取结果的行号栏（`N: `），且只在编号确实连续时才去。
  - PR #224 的其余部分（编排器页面，约 2,700 行）仍然开启：它需要基于 v0.6.104 的 ACP 改动重新变基。
- **关于 v0.6.104**：它现在也已发布到 npm；此前只打了 tag、没有发布。

## 0.6.104 (2026-11-27)

### English

- **Feat(media): native DSH right-sidebar media previewers, Cloudflare Tunnel authorization, RFC 9110 Range/HEAD streaming, transparent FFmpeg compatibility transcoding, and remote-safe UI.**
  - **Cloudflare Tunnel & remote-browser auth:** plugin HTTP routes now delegate request authorization to DSH's `connection.requestRejection` (with a same-origin `Host`/`X-Forwarded-Host` fallback) so authenticated remote DSH browsers can load media and settings seamlessly while cross-site, `null`, `file://`, and unauthenticated callers remain rejected (`401`/`403`).
  - **Full RFC 9110 media streaming:** `/plugins/agy-link/media` now supports `HEAD`, suffix/open-ended/clamped byte ranges (`206` / `416`), `ETag`/`Last-Modified` (`304 Not Modified`), and `?download=1` (`Content-Disposition: attachment`). Persisted session `cwd`s are included as read-only media workspace roots.
  - **Transparent FFmpeg/FFprobe compatibility cache:** non-browser-playable videos (`yuvj420p`/`yuv444p`/10-bit/HEVC/AVI/MOV/non-faststart MP4s) and extended images (`.tif/.tiff/.heic/.heif`) are inspected lazily, passed through at zero cost when already compliant, losslessly faststart-remuxed or transcoded to `H.264 + yuv420p + even dimensions + AAC + faststart` (or PNG for images) into a bounded content-addressed disk cache (`512 MiB` / 7-day LRU/TTL) with in-flight deduplication and `?raw=1` bypass.
  - **Native right-sidebar previews & remote-safe controls:** registers `dsh-agy-link/video`, `dsh-agy-link/audio`, and `dsh-agy-link/image-compat` with DSH's `documentPreviews` and `sidebar.right.tab.document` slots, adds `?compat=1` auto-retry and real HTTP error diagnostics in both Lightbox and Sidebar previews, adds the `builtInMediaPreviewOnly` (`DSH_AGY_BUILTIN_MEDIA_ONLY`) setting, and automatically hides/refuses host OS `/open` launches from remote browsers.
- **Fix(acp): persist ACP session binding on first real output and surface background-task waiting state.**
  - `runAcpAttempt()` now writes an interim `conversationId` binding on first real output (preserving existing `lastMessageCount`, `sentImageIds`, and `lastInputTokens` until final settlement), preventing manual stops or host restarts during long background jobs from losing ACP continuity and triggering a cold 400k+ token re-compaction.
  - `TaskActivityTracker` merges newly created `task-*.log` runs into `SubagentTracker.snapshot()` so the header pill shows active background tasks, and `BackgroundWaitMonitor` emits a one-shot bilingual `[Background wait]` notice after 12s of post-reply quiet time explaining that agy is waiting on named background task(s) and stopping will cancel them.
- **Fix(pool): enforce strict single-account-per-family lock and drop narrow-account splitting.** Concurrent turns in the same model family (including Gemini + shared-group Argon) stay locked onto the family's single active account and never split to narrower accounts or resurrect rotated-away accounts from stale session bindings.
- **Perf(boot): non-blocking async boot maintenance, async ecosystem sync with skip-list, and client DOM mutation filtering.** Deferred boot maintenance, orphan MCP process-table inspection, and account ecosystem mirroring now run asynchronously without blocking the host event loop, skip dependency/VCS/cache directories while preserving mtimes, and filter irrelevant DOM mutations before scheduling client image/link scans.

### 中文

- **特性(媒体)：接入 DSH 原生右侧栏媒体预览、修复 Cloudflare Tunnel 鉴权、补齐 RFC 9110 Range/HEAD 协议、增加 FFmpeg 透明兼容转码缓存，以及远程/纯内置安全模式。**
  - **Cloudflare Tunnel 与远程浏览器鉴权**：插件 HTTP 路由优先委托 DSH 宿主 `connection.requestRejection`（附 `Host`/`X-Forwarded-Host` 同源回退），远程访问不再因硬编码回环校验被拦，同时继续拦截跨站、`null`、`file://` 与未登录请求（`401`/`403`）。
  - **完整 RFC 9110 媒体传输**：`/plugins/agy-link/media` 补齐 `HEAD`、后缀/开放/越界钳位 `Range`（`206`/`416`）、`ETag`/`Last-Modified`（`304`）与 `?download=1`（`Content-Disposition: attachment`），并将持久化会话的 `cwd` 纳入只读媒体工作区根目录。
  - **FFmpeg/FFprobe 透明兼容转码与缓存**：惰性探测本地视频与扩展图片；标准 H.264/yuv420p+faststart MP4 与 WebM 零开销直出，非 faststart/MOV 无损重封装，不兼容像素格式或编码（`yuvj420p`/`yuv444p`/HEVC/AVI 等）与 TIFF/HEIC 透明转码为浏览器通用 `H.264 + yuv420p + 偶数分辨率 + AAC + faststart`（或 PNG），落盘内容寻址有界缓存（512 MiB / 7 天定期清理）并支持并发去重与 `?raw=1` 旁路。
  - **原生右侧栏预览与零宿主机弹窗**：向 DSH `documentPreviews` 与 `sidebar.right.tab.document` 注册视频、音频与扩展图片预览器；Lightbox 与右侧栏均支持视频 `?compat=1` 自动重试与真实 HTTP 错误诊断；新增「仅使用内置媒体预览（`builtInMediaPreviewOnly` / `DSH_AGY_BUILTIN_MEDIA_ONLY`）」开关，远程浏览器默认自动隐藏并拒止宿主机 `/open` 弹窗。
- **修复(ACP)：首帧真实输出即持久化会话绑定，并暴露后台任务等待状态。**
  - `runAcpAttempt()` 在收到首帧真实输出时立即落盘临时 `conversationId` 绑定（保留原 `lastMessageCount`/`sentImageIds`/`lastInputTokens` 直至回合结算），避免长后台任务期间用户手动停止或宿主重启丢失 ACP 会话而触发冷启动重压。
  - `TaskActivityTracker` 将本轮新建的 `task-*.log` 纳入 `SubagentTracker.snapshot()` 头部运行胶囊；`BackgroundWaitMonitor` 在主回复输出完毕并静默等待后台任务超过 12 秒时发出单次双语 `[后台等待]` 提示，明确说明正在等待的具体任务 ID 以及此时停止会一并中止后台任务。
- **修复(账号池)：严格执行同模型族单账号锁定，移除窄账号拆分。** 同一模型族（含 Gemini 与共享组 Argon）下的并发会话始终收敛到单一活跃账号，不再因存在窄能力账号或陈旧会话绑定而切号或复活已轮换账号。
- **性能(启动与客户端)：启动维护与生态同步全面异步化，客户端 DOM 变更前置过滤。** 延迟启动维护、孤儿 MCP 进程表巡检与多账号生态镜像改为非阻塞异步执行，同步跳过依赖/VCS/缓存目录并保留时间戳；客户端 `MutationObserver` 先过滤无关节点变化再调度扫描。

## 0.6.103 (2026-11-27)

### English

- **Change(prompt): the default single-message budget is 150,000 bytes, down from 180,000 (resolves issue #223).** agy cuts a prompt above its ~192,000-byte ceiling silently, and its own system prompt, tool schemas and skills are counted against the same ceiling on top of this plugin's prompt. The largest overhead measured is about 27 KB; the old default left 12 KB of margin, so agy cut the tail off a request that was inside the plugin's budget — with nothing downstream to show for it. 150,000 leaves 42 KB.
  - **What changes for you:** in a very long conversation, about 30 KB less history is carried inline per turn. Nothing is lost — it moves into the plugin's own digest / archive path, which the model can read and you can see.
  - A test now pins that the margin exceeds the largest overhead measured, so raising the default back is a deliberate act rather than an accident.
  - `promptMaxBytes` still overrides the default per installation (16,000–192,000).

### 中文

- **变更(提示词)：默认的单条消息预算从 180,000 字节降到 150,000（解决 issue #223）。** agy 会对超过约 192,000 字节上限的提示词静默截断，而它自己的系统提示词、工具 schema 与技能会和本插件的提示词共用这份上限。目前实测到的最大开销约 27 KB；旧默认值只留了 12 KB 余量，于是 agy 把一份在本插件预算之内的请求从尾部切掉了——而下游毫无迹象。150,000 留出 42 KB。
  - **对用户的影响**：在很长的对话里，每回合内联携带的历史少约 30 KB。内容不会丢失——它移入插件自己的摘要 / 归档路径，模型可以读取，你也看得到。
  - 现在有一个测试钉住"余量必须大于实测到的最大开销"，把默认值调回去只能是有意为之，不会是无意改动。
  - `promptMaxBytes` 仍可按安装环境覆盖默认值（16,000–192,000）。

## 0.6.102 (2026-11-27)

### English

- **Fix(release): the publish verification window is fifteen minutes, up from six.** No user-facing change; this release exists to exercise the fix on the real pipeline. Under strict verification the six-minute window turned three healthy publishes red — v0.6.76, v0.6.93 and v0.6.101 each exited 0, stayed unreadable just past the window, and appeared on the registry about a minute later. A red run for a publish that worked is as misleading as a silent skip. The default window had no test, which is how it stayed too short; two now pin it.

### 中文

- **修复(发布)：发布后的注册表验证窗口从 6 分钟延长到 15 分钟。** 无面向用户的变化；这个版本的存在就是为了在真实流水线上验证这处修复。在严格验证模式下，6 分钟的窗口让三次健康的发布显示为失败——v0.6.76、v0.6.93 与 v0.6.101 都是 `npm publish` 以 0 退出、在窗口尽头仍不可读、约一分钟后出现在注册表上。一次其实成功的发布显示为红色，和静默跳过一样有误导性。默认窗口此前没有测试，所以一直偏短；现在有两个用例钉住它。

## 0.6.101 (2026-11-27)

### English

- **Feat(prompt): the single-message budget is now a setting — `promptMaxBytes` (issue #223). Default unchanged (180,000).** agy truncates a prompt above its ceiling silently, and its own system prompt, tool schemas and skills are counted against the same ceiling on top of this plugin's prompt. How much room that leaves varies per installation (about 27 KB in the reporter's), so the 12 KB between the plugin's budget and agy's 192,000-byte ceiling is not always enough: a request inside the budget could still be cut from the tail, with nothing downstream to show for it.
  - Lowering `promptMaxBytes` (env `DSH_AGY_PROMPT_MAX_BYTES`) moves more history into the plugin's own digest / archive path — which is visible — instead of agy's silent cut. `150000` is a reasonable first value when the model reports truncation inside the default budget.
  - **Bounds are part of the setting.** One resolver (`promptBudgetBytes`) accepts a whole number in **[16,000, 192,000]** and otherwise falls back to the default: above agy's ceiling the silent cut would simply return, and below the floor there is no room for a policy, an environment and a request. The config route validates the same range.
  - Every place that applied the old constant now shares the resolver: the final tail trim, context delivery (inline versus archive), the compaction prompt and the live-last guard.
- **Fix(prompt): the live-last guard scales its head reserve with the budget.** `protectTrailingRequest` reserved a fixed 24,000 bytes for the head. Under any budget that leaves less room than that beside the final message, it took its "request nearly fills the budget" branch and returned the head alone — dropping the very message it exists to keep, although that message fit easily. The reserve is now `min(24,000, budget / 4)`. Unreachable while the budget was a constant; exposed by the first test of the new setting.
- **Docs.** `promptMaxBytes` in `docs/CONFIGURATION.md`; the #223 entry in `docs/KNOWN-GAPS.md` now names it as the precise workaround and explains why it is preferable to making every session compact sooner.

### 中文

- **特性(提示词)：单条消息预算成为可配置项——`promptMaxBytes`（issue #223）。默认值不变（180,000）。** agy 会对超过上限的提示词静默截断，而它自己的系统提示词、工具 schema 与技能会和本插件的提示词共用这份上限。余量因环境而异（报告者处约 27 KB），所以插件预算与 agy 的 192,000 字节上限之间的 12 KB 并不总是够用：一份在预算之内的请求仍可能被从尾部截掉，而下游毫无迹象。
  - 调低 `promptMaxBytes`（环境变量 `DSH_AGY_PROMPT_MAX_BYTES`）会把更多历史移入插件自己的摘要 / 归档路径——那是可见的——而不是 agy 的静默截断。当模型报告在默认预算内仍被截断时，`150000` 是一个合理的第一步。
  - **边界是设置的一部分。** 唯一的解析函数（`promptBudgetBytes`）只接受 **[16,000, 192,000]** 内的整数，否则回落到默认值：超过 agy 的上限只会让静默截断回来，低于下限则放不下策略、环境与一条请求。配置路由校验同一区间。
  - 原先使用那个常数的每一处现在共用同一个解析函数：最终的尾部截断、上下文转交（内联还是归档）、压缩提示词，以及"保尾"保护。
- **修复(提示词)："保尾"保护的头部预留随预算缩放。** `protectTrailingRequest` 原先为头部固定预留 24,000 字节。只要预算在待保消息旁留不出这么多，它就会走进"请求几乎占满预算"的分支、只返回头部——把它本要保护的那条消息整个丢掉，尽管那条消息明明放得下。现在预留为 `min(24,000, 预算 / 4)`。在预算还是常数时不可达；是新设置的第一个测试把它暴露出来的。
- **文档。** `promptMaxBytes` 写入 `docs/CONFIGURATION.md`；`docs/KNOWN-GAPS.md` 的 #223 条目把它列为精确的缓解办法，并说明为什么它优于让所有会话更早压缩。

## 0.6.100 (2026-11-27)

### English

- **Fix(translation): translation works again on agy 1.5.18 (fixes #220).** The translation worker has no first prompt — its turns arrive over stdin — so it started as `-p --output-format stream-json …`. agy 1.5.18 takes the token right after a bare `-p` as the prompt, read `--output-format` as it and exited 2 before the first input, so the translate button, `/tsl` and auto-translate all failed with `AGY_ERROR`. The worker now starts with `-p=`. **Verified live on 1.5.18**: that spelling starts a session which then answers consecutive stdin turns (two turns, process alive). A separate empty argument (`-p ""`) or no `-p` at all passes argument validation but sends an *empty* first turn, fails with `backend returned an empty conversation id` and exits 1 — the worker would die before its first input.
- **Fix(prompt): auto-review keeps the pending tool call when a long session overflows the prompt budget (fixes #221).** DSH's auto-review sends the environment, the retained session items in order and the pending tool call **last** — its policy is positional ("The final message is the pending tool call"). With no assistant message to put the live request first, the whole history went out in order and the 180,000-byte trim cut it from the **tail**: the pending call vanished, the reviewer failed closed, and every tool call in a long session became an approval prompt (49 times in one reported session). The order is kept and the **middle** is elided instead: the policy, the environment and the pending call all survive whenever that call fits the budget; a call that nearly fills the budget by itself keeps its two ends. Scoped to requests with no assistant anchor (auto-review, session titles); chat hops already lead with the live request and are unchanged.
- **Feat(commands): opt-out switches for the `/a*` shortcuts and `/tsl` (merges PR #222 by @lomeliDev).** `slashCommandsEnabled` (env `DSH_AGY_SLASH_COMMANDS_ENABLED`) skips the top-level `/aplan`, `/agoal`, `/agrill`, `/aboost`, `/aswarm`, `/ateamwork`, `/aschedule`, `/abrowser`, `/acmd`, `/acompact`, `/afork`, `/alearn` shortcuts and always keeps `/agy`; `tslEnabled` (env `DSH_AGY_TSL_ENABLED`) skips only the `/tsl` command entry — automatic translation and the translate action keep working. Both default to **on**, are read at registration time (next start), are settable in **Settings → Runtime controls** and validated as booleans by the config route.
- **Docs: agy truncates an oversized prompt silently, and nothing downstream can see it (issue #223).** One message keeps about 191.6 KB on agy 1.5.18; the rest is cut from the tail and a `<truncated N bytes>` marker is added in the model's view only. agy's own system prompt, tool schemas and skills count against the same budget on top of this plugin's prompt, so a request inside the plugin's own 180,000-byte budget can still be cut. The limit, the reason and the current workaround (make DSH compact sooner) are now in `docs/KNOWN-GAPS.md`; no detection yet. Also corrects the documented default of `contextTransferFileAboveBytes` (55000 → 150000).
- **Refactor: `prompt.ts` and `prompt-text.ts` stay inside the line budget.** Both sat at the 600-line ceiling, so the new guard got its own module (`live-last-request.ts`) and the model-switch binding cleanup moved to `stale-model-bindings.ts`. No behaviour change.

### 中文

- **修复(翻译)：agy 1.5.18 上翻译恢复可用（修复 #220）。** 翻译常驻进程没有首条提示词——它的各轮输入来自 stdin——所以以 `-p --output-format stream-json …` 启动。agy 1.5.18 会把紧跟裸 `-p` 的那个参数当成提示词，于是把 `--output-format` 当成了提示词，在第一条输入之前就以退出码 2 退出，「译成人话」按钮、`/tsl` 与自动翻译全部报 `AGY_ERROR`。现在以 `-p=` 启动。**已在 1.5.18 上实测**：这种写法会启动一个随后能连续应答 stdin 各轮输入的会话（两轮，进程存活）。而单独传空参数（`-p ""`）或干脆不传 `-p` 虽能通过参数校验，却会发出一个**空的**首轮回合，报 `backend returned an empty conversation id` 并退出码 1——常驻进程在第一条输入之前就会死掉。
- **修复(提示词)：长会话超出提示词预算时，auto-review 不再丢掉待审的工具调用（修复 #221）。** DSH 的 auto-review 按「环境 → 按序的保留会话项 → 待审工具调用」发送，**待审调用排在最后**，其策略文本明确依赖这一位置（"The final message is the pending tool call"）。由于没有 assistant 消息可把实时请求提到前面，整段历史按序发出，在 180,000 字节处被从**尾部**截断：待审调用消失，审查模型只能 fail-closed，长会话里每个工具调用都变成审批弹窗（一个会话里报了 49 次）。现在保持顺序不变，改为省略**中间**：只要待审调用本身放得下，策略、环境与待审调用都会保留；调用自身几乎占满预算时，保留它的首尾两端。只作用于没有 assistant 锚点的请求（auto-review、会话标题）；普通对话本来就以实时请求开头，行为不变。
- **特性(命令)：`/a*` 快捷命令与 `/tsl` 可关闭（合并 PR #222，作者 @lomeliDev）。** `slashCommandsEnabled`（环境变量 `DSH_AGY_SLASH_COMMANDS_ENABLED`）跳过顶层的 `/aplan`、`/agoal`、`/agrill`、`/aboost`、`/aswarm`、`/ateamwork`、`/aschedule`、`/abrowser`、`/acmd`、`/acompact`、`/afork`、`/alearn`，`/agy` 始终保留；`tslEnabled`（环境变量 `DSH_AGY_TSL_ENABLED`）只跳过 `/tsl` 命令入口——自动翻译与翻译按钮照常工作。两者**默认开启**，在注册时读取（下次启动生效），可在**设置 → 运行时控制**中开关，配置路由按布尔校验。
- **文档：agy 会对过长的提示词静默截断，且下游完全看不到（issue #223）。** agy 1.5.18 下单条消息约保留 191.6 KB，其余从尾部截掉，并只在模型视角里加一个 `<truncated N bytes>` 标记。agy 自己的系统提示词、工具 schema 与技能会和本插件的提示词共用这份预算，所以一份在本插件 180,000 字节预算之内的请求仍可能被截。上限、原因与当前的缓解办法（让 DSH 更早压缩）已写入 `docs/KNOWN-GAPS.md`；目前尚无检测。同时更正了 `contextTransferFileAboveBytes` 的文档默认值（55000 → 150000）。
- **重构：`prompt.ts` 与 `prompt-text.ts` 回到行数预算之内。** 两者都贴在 600 行上限，新的保护逻辑另起模块（`live-last-request.ts`），模型切换时的绑定清理移入 `stale-model-bindings.ts`。无行为变化。

## 0.6.99 (2026-11-26)

### English

- **Fix(ecosystem): the settings panel now scans every active session's workspace, so it agrees with `/agy skills` (fixes #219).** The two share one inventory but answered differently: the command resolves a root for its session (configured `workspaceRoot`, else the session cwd), while `GET /ecosystem` called `inspect()` with no root and saw the global roots only. Skills installed in a project (e.g. `<cwd>/.agents/skills/`) were listed by the command and missing from the panel.
  - A **pinned root is still the only root scanned** — an explicit argument, or the configured `workspaceRoot`. That is what the command scans for one session, so the panel must not widen it.
  - When nothing is pinned, the panel covers every active session directory. `mergeEcosystemSnapshots` (a pure function) combines the single-root inventories and de-duplicates each kind by the key it is rendered by (skills and MCP servers by name within source/plugin, agents by `name:source` — the React key — plugins by id, rules by path); two workspaces exposing the same name are one item. The single-root scan itself is untouched.
  - The snapshot reports `workspaceRoots`, every root that was actually scanned.
- **Fix(mcp): the default-configuration bridge diagnostic is now an info line that says how to opt in (merges PR #218 by @ZhangjiaxinGZS).** Follow-up to #213. With both `mcpBridge` and `forwardSystemPrompt` at their factory defaults, a chat step that advertises host tools no longer raises a warning against shipped defaults: the first occurrence goes to the host's info logger and points to **Settings → Runtime → Reverse MCP bridge** and to `forwardSystemPrompt`. Enabling just one of the two is the half-configured case worth a warning, and that warning now names the capability that is still missing. Deduplication and `/status.bridgeDiagnostic` are unchanged.

### 中文

- **修复(生态)：设置面板现在会扫描每个活跃会话的工作区，与 `/agy skills` 的结果一致（修复 #219）。** 两者共用同一套发现逻辑，给出的答案却不同：命令为其会话解析一个根（配置的 `workspaceRoot`，否则会话 cwd），而 `GET /ecosystem` 调 `inspect()` 时不带根，只看得到全局根。于是装在项目里的技能（如 `<cwd>/.agents/skills/`）命令能列出、面板里却没有。
  - **固定根仍然只扫这一个根**——显式参数，或配置的 `workspaceRoot`。命令为单个会话扫的就是它，面板不得擅自扩大。
  - 没有固定根时，面板覆盖每个活跃会话目录。`mergeEcosystemSnapshots`（纯函数）把各单根清单合并，并按各类别的渲染键去重（技能与 MCP 按来源/插件内的名字，agent 按 `name:source`——即 React key——插件按 id，规则按路径）；两个工作区暴露同名项只算一个。单根扫描本身未改。
  - 快照新增 `workspaceRoots`，列出实际扫描过的每个根。
- **修复(MCP)：出厂默认配置下的桥诊断改为 info，并说明如何开启（合并 PR #218，作者 @ZhangjiaxinGZS）。** #213 的后续。当 `mcpBridge` 与 `forwardSystemPrompt` 都停在出厂默认值时，声明了宿主工具的对话步骤不再对"默认配置"发出警告：首次出现走宿主的 info 日志，并指向 **设置 → 运行时 → 反向 MCP 桥** 与 `forwardSystemPrompt`。只开启其中一项才是值得警告的"配了一半"，那条警告现在会点名仍缺的能力。去重与 `/status.bridgeDiagnostic` 不变。

## 0.6.98 (2026-11-26)

### English

- **Fix(quota): clear expired model/family cooldowns on quota refresh and warmup.** When a quota refresh or warmup confirms that a bucket has recovered (e.g., reset boundary passed or quota is > 0 without an active upstream reset window), stale family cooldowns are reconciled instead of leaving cards stuck with a "cooling" badge at 100%.
- **Fix(client): stop console screen flickering on post-login refreshes and scrolling.**
  - `SessionStatus` isolates the 1.5s `/session-view` polling, `useAgyStatus`, and 30s countdown tick inside `HeaderBadge`, so header polls no longer re-render an open `ConsoleDialog` / `Modal` / `SettingsSection`;
  - `useSessionView` checks shallow equality across all fields and defers state commits while `isScrollActive()`;
  - `agyIcon` uses deterministic gradient IDs by size instead of incrementing `agyIconSeq` per render;
  - `html.agy-scrolling` now pauses animations and transitions inside embedded `.agy-console` mounts (Settings / Plugins pages) as well as `.agy-modal-panel`, `scroll-guard` avoids redundant class toggles and listens to passive `touchmove`, quota shimmer animates via paint-only `background-position` instead of per-bar `transform` GPU layers, card styles drop hover `box-shadow` transitions, and `.agy-modal-body` / `.agy-console` set `overflow-anchor: none` (`overflow-x: clip` on `.agy-console`).
- **Fix(session-view): predict the header account with the session's model (merges PR #216 by @Ronnoc).** `resolveEligibleActiveAccountId` now applies the narrowest-capability preference only when a concrete `model` is known (preserving family pins in un-scoped pool snapshots), and `/session-view` refines existing family predictions with the session's resolved model.
- **Fix(session-view, prompt): report live in-flight account and clear stale same-family bindings on model switch (`a1bb6f5`).** `ActiveRunTracker` tracks active and pre-spawn runs so `/session-view` reports the live running account instead of stale sticky bindings, and switching models within a family clears older stale bindings in that family.
- **Fix(mcp): issue #215 bridge error passthrough, one-shot `defer_execute_tool` activation, and ambiguous DB telemetry.**
  - `bridge.mjs` preserves raw HTTP status + plain-text bodies (e.g., 403/502) instead of overwriting them with `JSON.parse` `SyntaxError`s, and throws an explicit error on 200 non-JSON `/tools` responses instead of silently returning an empty tool list;
  - `mcp-bridge` auto-activates unloaded deferred tools via `defer_execute_tool` at most once inside the exact same admitted step + `allows` policy, prioritizes structured error codes over centralized text matching, never bypasses permission denials, and records audit + visible tool-result provenance;
  - `provider/attempt` emits a deduplicated diagnostic log when fallback `diffConversations` sees multiple new DBs (`ambiguous: true`).

### 中文

- **修复(配额)：在额度刷新与预热后同步清理已失效的模型/分组冷却。** 当刷新或预热确认对应分组额度已恢复（例如重置窗口已过或额度 > 0 且无有效上游重置时间）时，自动对账并清除残留冷却状态，避免界面在 100% 额度下仍卡在“冷却中”。
- **修复(客户端)：解决控制台登录后与上下滚动时的闪屏问题。**
  - `SessionStatus` 将 1.5s `/session-view` 轮询、`useAgyStatus` 与 30s 倒计时隔离在 `HeaderBadge` 子组件内，不再连带重渲染打开中的 `ConsoleDialog` / `Modal` / `SettingsSection`；
  - `useSessionView` 增加全字段判等并在滚动期间延迟提交状态；`agyIcon` 改用按尺寸确定的渐变 ID，避免每次渲染销毁重建 SVG `<linearGradient>`；
  - `html.agy-scrolling` 同步冻结设置页/插件页中嵌入式 `.agy-console` 的动画与过渡，`scroll-guard` 去重滚动激活并监听 `touchmove`，微光进度条改为纯绘制 `background-position` 扫光（移除 `transform` 合成层抖动），卡片移除悬停 `box-shadow` 过渡，`.agy-modal-body` 与 `.agy-console` 禁用 `overflow-anchor` 并将 `.agy-console` 设为 `overflow-x: clip`。
- **修复(会话视图)：按当前会话模型预测顶栏账号（合并 PR #216，作者 @Ronnoc）。** `resolveEligibleActiveAccountId` 仅在已知具体模型时启用最窄能力偏好（无模型时保留家族置顶），`/session-view` 使用会话模型细化已有家族预测。
- **修复(会话视图/提示词)：上报在途真实账号并在同家族切模型时清理过期绑定（`a1bb6f5`）。** `ActiveRunTracker` 跟踪在途及预启动运行以替代过期 sticky 绑定，并在同家族内切换模型时清理旧绑定。
- **修复(MCP)：Issue #215 非 JSON 错误透传、`defer_execute_tool` 单次自动激活与并发 DB 歧义日志。**
  - `bridge.mjs` 透传非 200 纯文本错误（如 403/502）而非被 `JSON.parse` 异常覆盖，并在 `200` + 非 JSON `/tools` 响应时明确报错而不静默退化为空工具列表；
  - `mcp-bridge` 对懒加载未激活工具优先识别结构化信号（集中兜底文本匹配），在绝不绕过权限拒绝的前提下仅于同一准入 step + 策略边界内自动调用一次 `defer_execute_tool` 重试，并保留审计与结果留痕；
  - `provider/attempt` 读取 `diffConversations` 的 `ambiguous` 标志并在同一回合内输出一次去重诊断日志。

## 0.6.97 (2026-11-26)

### English

- **Fix(models): the offline lineup now mirrors agy 1.5.18 (33 models, cross-checked against the ACP `models.availableModels` payload).** The lineup is only read when discovery cannot run, so this drift was invisible on a signed-in machine — but a signed-out user would have been offered models agy retired and denied tiers agy now ships.
  - **Retired:** `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator-argon`, `gpt-oss-120b-medium`, and the Hydrogen `xhigh` tier.
  - **Back:** `gemini-3.7-flash`, `gemini-3.6-flash`, and `gemini-3.1-pro` (two tiers: `low` | `high`).
  - **New:** a `max` tier on both Claude 5.5 lines.
  - `PREFERRED_OPENAI` still names the GPT-OSS id: it is used only when a catalog offers that family and is validated against the live catalog first.
- **Feat(pool): the narrowest-capability preference now works in real pools (merges PR #214 by @Ronnoc).** PR #211 scored each account from `quotas[family].models` — a field only the REST path fills. The default refresh is CLI-first (`agy -p /usage`), which reports per-group numbers and no model list, so every account scored 0 and the pinned account always won; the #211 tests passed only because their fixtures pre-filled `models`. When the quota breakdown lists no models, the score now falls back to the account's **own discovered catalog**. A generic `fallback` catalog is not evidence (it would be identical for every account), so it still scores 0.
- **Feat(mcp): scope the reverse bridge and route tool-name collisions (merges PR #213 by @ZhangjiaxinGZS).**
  - **`mcpBridgeScope`** (Settings → Runtime controls, default `all`): `host-only` leaves basic file and terminal tools to AGY, saving room under its 20,000-token toolbox limit. Applies to discovery, direct calls and PTC inner dispatch.
  - **Collision routing.** When an exposed DSH tool has the same name as an AGY built-in (`send_message`, `read_file`, …), the prompt now names it and requires dispatch through this session's `dsh-tools-<port>` server. Previously `send_message` resolved to AGY's **own** tool, which does not know DSH agent ids and failed with `recipient not found`. Only affects sessions with the bridge enabled, and no routing hint is added when nothing is exposed.
  - **Bridge diagnostic.** A chat step that advertises host-extension tools while `mcpBridge` or `forwardSystemPrompt` is off emits **one deduplicated warning** and records the tool names and disabled settings in `/status.bridgeDiagnostic` (cleared by the next healthy step). Note this is visible under the shipped defaults, where both switches are off: it is the plugin saying so, once, instead of leaving preset tools silently unreachable.
  - The bridge is now closed if it comes up disabled, and step capture is skipped while no bridge exists.
- **Tooling: `npm run lineup:check`.** Compares the offline lineup with `agy models` at slug level through the runtime's own parse/fold functions, so its verdict matches the test that pins "fallback == folded discovery". It reports retired, missing and reordered slugs, and exits `2` (not `1`) when agy lists nothing — an empty catalog is inconclusive, not drift.

### 中文

- **修复(模型)：离线模型列表已镜像 agy 1.5.18（33 个，与 ACP 的 `models.availableModels` 交叉核对）。** 这份列表只在无法发现时才被读取，所以登录状态下看不出漂移——但未登录的用户会被提供 agy 已退役的模型，也拿不到 agy 新增的档位。
  - **退役：** `gemini-pro-orchestrator-neon`、`gemini-pro-orchestrator-argon`、`gpt-oss-120b-medium`，以及 Hydrogen 的 `xhigh` 档。
  - **回归：** `gemini-3.7-flash`、`gemini-3.6-flash`、`gemini-3.1-pro`（两档：`low` | `high`）。
  - **新增：** 两条 Claude 5.5 线路各增加 `max` 档。
  - `PREFERRED_OPENAI` 仍指向 GPT-OSS：它只在目录提供该家族时才被使用，且先对照实时目录校验。
- **特性(账号池)：最窄能力偏好现在在真实账号池里生效了（合并 PR #214，作者 @Ronnoc）。** PR #211 用 `quotas[family].models` 给账号打分，而该字段只有 REST 路径会填。默认刷新是 CLI 优先（`agy -p /usage`），只返回分组数字、没有模型列表，于是每个账号都是 0 分、置顶账号永远胜出；#211 的测试之所以通过，是因为 fixture 预填了 `models`。现在当配额明细没有模型时，分数回落到该账号**自己发现的目录**。通用的 `fallback` 目录不算证据（对所有账号都一样），仍记 0 分。
- **特性(MCP)：限定反向桥范围，并路由同名工具冲突（合并 PR #213，作者 @ZhangjiaxinGZS）。**
  - **`mcpBridgeScope`**（设置 → 运行时控制，默认 `all`）：`host-only` 把基础文件与终端工具留给 AGY，为它 20,000 token 的工具箱上限省出空间。作用于发现、直接调用与 PTC 内层派发。
  - **冲突路由。** 当暴露的 DSH 工具与 AGY 内建工具同名（`send_message`、`read_file` 等），提示词现在会点名它，并要求经本会话的 `dsh-tools-<port>` 派发。此前 `send_message` 会落到 AGY **自己的**工具，它不认识 DSH 的 agent id，报 `recipient not found`。只影响启用桥的会话；没有可暴露工具时不加路由提示。
  - **桥诊断。** 当某个对话步骤声明了宿主扩展工具，而 `mcpBridge` 或 `forwardSystemPrompt` 处于关闭时，发出**一条去重后的警告**，并把工具名与被关闭的设置记入 `/status.bridgeDiagnostic`（下一个健康步骤清除）。注意这在出厂默认下即可见，因为两个开关默认都关：这是插件把事实说一次，而不是让预设工具默默不可达。
  - 桥在禁用状态下启动时会被关闭；没有桥时跳过步骤捕获。
- **工具：`npm run lineup:check`。** 通过运行时自己的解析/折叠函数，在 slug 层面比对离线列表与 `agy models`，判定结果与"离线列表 == 折叠后的发现结果"那条测试一致。它会报告退役、缺失与顺序变化的 slug；当 agy 什么都没列出时退出码为 `2`（不是 `1`）——空目录是"无法判断"，不是漂移。

## 0.6.96 (2026-11-26)

### English

- **Fix(client): the console no longer flashes while it scrolls.** Sixth report of the same symptom; the overlay itself had been isolated long ago, so the remaining per-frame work was work the console generated itself:
  - decorative animation kept running inside the scrolling subtree (quota shimmer, progress transitions), forcing a compositor repaint every frame — it is now paused for the whole `.agy-modal-panel` subtree for the duration of the gesture, via `html.agy-scrolling` owned by `scroll-guard` (the first cut only paused `.agy-modal-body`; the reporter confirmed the residual flash was the **panel content** — the header's spinner and status chips repaint the same layer the scroller moves in);
  - the 3s `/status` poll re-rendered the whole console tree whenever it landed mid-scroll. The snapshot is still stored immediately; only listener notification waits for the scroll to settle;
  - a second signal, `onScrollIdle()`, resumes the overlay's own deferred updates when the gesture ends, whether or not an overlay is open — otherwise scrolling inside the console froze its live readouts until it was closed. The deferred flush re-subscribes on demand, so a client teardown/reload cannot leave the console permanently stale;
  - the overlay stylesheet moved to `src/client/modal-css.ts` (`global-css.ts` was at the 600-line budget ceiling).
- **Fix(quota): one Gemini bucket when upstream merges Argon into the group.** agy 1.5.15+ reports the merged Gemini pool under **both** keys: the group description lists "Gemini 4 Argon" as a member, and the same physical bucket is written again as `quotas.argon`. `argonSharesGoogleGroup()` required `quotas.argon` to be *absent*, so the primary account was classified as two independent ledgers and its card grew a phantom "Argon 0%" row plus a second cooldown badge. The group's own membership list is now the only authoritative signal; a group that does not list Argon keeps its own row.
- **Tests: the suite is partitioned into domain directories mirroring `src/`** (`test/<domain>/`), the three largest suites are split by behaviour, and `scripts/fast-test.mjs` maps changed source files to their domain suites for the inner TDD loop. See `test/README.md`.
- **Merge: `origin/main` v0.6.95 reconciled with the partitioned tree.** Upstream's additions made on the old flat paths were carried into the split files (the #207 Stop+Retry test, the `/status` `availableCommands` assertion, the router CSRF gate test) and its three new suites moved into their domain directories. `.spec/security-hardening.md` now describes the live step-route contract (`X-DSH-Route`); the invariants that still hold were kept, with test anchors rewritten to the new paths.

### 中文

- **修复(客户端)：控制台滚动时不再闪烁。** 同一症状的第六次报告；遮罩层本身早已隔离，剩下的每帧开销是控制台自己产生的：
  - 装饰性动画在滚动子树内持续运行（配额微光、进度过渡），迫使合成器每帧重绘——现在通过 `scroll-guard` 维护的 `html.agy-scrolling`，在整个手势期间暂停**整个 `.agy-modal-panel` 子树**的动画（第一版只暂停了 `.agy-modal-body`；报告者确认残留闪烁的是**面板内容**——头部的加载指示与状态标签和滚动器重绘同一层）；
  - 3 秒一次的 `/status` 轮询若恰好落在滚动中，会重渲染整棵控制台树。快照仍立即存储，只有监听器通知会等滚动稳定；
  - 新增第二个信号 `onScrollIdle()`：手势结束时恢复遮罩层自身被推迟的更新，无论遮罩是否打开——否则在控制台内滚动会让实时读数冻结，直到关闭控制台。被推迟的刷新会在需要时重新订阅，客户端 teardown/重载后不会永久停留在旧快照。
  - 遮罩层样式表移到 `src/client/modal-css.ts`（`global-css.ts` 已到 600 行预算上限）。
- **修复(配额)：上游把 Argon 并入同一分组时只算一个 Gemini 桶。** agy 1.5.15+ 会在**两个**键下报告同一个合并后的 Gemini 池：分组描述把 "Gemini 4 Argon" 列为成员，同一物理桶又被重复写成 `quotas.argon`。`argonSharesGoogleGroup()` 之前要求 `quotas.argon` **不存在**，于是主账号被判定为两个独立账本，卡片上多出一行幽灵 "Argon 0%" 和第二个冷却标签。现在分组自身的成员列表是唯一权威信号；未列出 Argon 的分组仍保留自己的行。
- **测试：测试套件按领域分目录，镜像 `src/` 分层**（`test/<domain>/`），三个最大的套件按行为拆分，`scripts/fast-test.mjs` 把变更的源文件映射到对应领域的测试以内环 TDD 运行。见 `test/README.md`。
- **合并：`origin/main` v0.6.95 与分目录后的树完成合并。** 上游在旧扁平路径上做的增量已带进拆分后的文件（#207 Stop+Retry 测试、`/status` 的 `availableCommands` 断言、路由 CSRF 门禁测试），其三个新套件移入各自的领域目录。`.spec/security-hardening.md` 现在描述的是现行的步骤路由契约（`X-DSH-Route`）；仍然成立的不变式予以保留，测试锚点改写为新路径。

## 0.6.95 (2026-11-26)

### English

- **Feat(pool): prefer the account with the fewest exclusive capabilities (merges PR #211).** Some accounts can only run `gemini-4-hydrogen` while others can run both `4h` and `gemini-4-neon`, and the two share one quota bucket. Rotation looked only at reset time, so a `4h` request could burn a dual-capability account and leave `4n` with nothing.
  - One rule: **give the request to the account that other models need least.** `exclusiveCapabilityScores` counts, per candidate, the models it supports that not every candidate supports (from `quotas[family].models`, base slugs with the effort suffix stripped). Models every candidate shares cancel out; accounts that report no model list score 0.
  - `orderByExpiry` gains a Priority 0 layer (fewest exclusive capabilities first); **within the same layer the order is unchanged**.
  - Stickiness: the current account keeps the turn only while it is in the narrowest layer, otherwise a narrower account takes over — at selection time only, never interrupting an in-flight request.
  - No configuration, no labels, no hard-coded model names; applies to other capability groups (Argon, …) too.

### 中文

- **特性(账号池)：优先使用"独占能力最少"的账号（合并 PR #211）。** 部分账号只能跑 `gemini-4-hydrogen`，另一部分 `4h` 与 `gemini-4-neon` 都能跑，而两者共用一个额度。原轮换只看重置时间，于是 `4h` 请求可能先烧掉双能力账号，之后 `4n` 无号可用。
  - 一条规则：**把请求交给别的模型最不需要的账号。** `exclusiveCapabilityScores` 统计每个候选账号"支持、但并非所有候选都支持"的模型数（来自 `quotas[family].models`，按 base slug 去 effort 后缀）。所有候选共有的模型相互抵消；未上报模型列表的账号记 0。
  - `orderByExpiry` 在原有排序前增加 Priority 0 层（独有能力少的优先）；**同层内顺序与原来完全一致**。
  - 粘性：当前账号只在"最窄层"内时保持，否则让位给更窄的账号——仅发生在选号时，不中断进行中的请求。
  - 无配置、无标签、不硬编码模型名；对 Argon 等其他能力组合同样适用。

## 0.6.94 (2026-11-26)

### English

- **Fix(client): eliminate O(N) DOM MutationObserver rescanning & `/status` bloat.**
  - `src/client/compaction.ts`, `mermaid-render.ts`, `decisions.ts`, and `images/scanner.ts` now stamp non-matching `<p>` elements, known non-mermaid `.md-code-block` nodes (before reading `textContent`), already-scanned markdown containers, and settled image-alt containers so large session histories no longer trigger full-DOM re-scans on every mutation.
  - Omit `availableCommands` from HTTP `/status` (`acpStatus`) to stop serializing 20 KB+ of skill descriptions on every 3s console poll.
- **Fix(quota): stop background pool sweeps from locking the manual refresh UI and skip workspace MCP startup in `/usage`.**
  - `QuotaService.refreshAccountQuota` now only populates `refreshingAccounts()` for manual (`force === true`) refreshes so unattended serial startup/background sweeps no longer lock the console button as `刷新中` / `同步中`.
  - `readAgyUsage` spawns `agy -p /usage` with `cwd: tmpdir()` so project-local config never triggers unnecessary startup overhead.
- **Fix(btw): grant read-only tool permissions for `/atw` side questions.** `BtwService` now passes `mode: 'default'` with `disableSlashCommands: true` and an explicit read-only `--settings` permission profile (`BTW_READ_ONLY_PERMISSIONS`, denying mutating tools), resolving `warning: --mode plan has no effect while slash command expansion is disabled` and `read_file` auto-denial in headless `agy 1.5.x`.
- **Fix(mcp): keep reverse MCP call IDs unique across bridge restarts (PR #209 by @ZhangjiaxinGZS).** Replaced incrementing `callSeq` with `randomUUID()` (`'agy-mcp-' + randomUUID()`) in `src/host/mcp-bridge.ts`.
- **Fix(usage): emit bucket-consistent zero-delta usage on concurrent tool cuts (Issue #210).** `RunRecording` remembers `lastEmittedUsageBuckets` (`cacheRead` / `cacheWrite`) and exposes `zeroDeltaUsageForCut()`, wired through `EventMapper` into `buildToolCallBlock` so parallel tool cuts `2..N` emit zero-delta `{ type: 'usage' }` chunks matching prior cache bucket presence while preserving strict 1x token totals and leaving `emitFailure()` sample-free when no measurement exists.
- **Fix(security,credentials,acp,rotation): address verified Issue #207 P0 & P1 bugs.**
  - **Cross-process slot lock (`src/domain/credentials/lock.ts`)**: stop falling through on live non-stale locks and acquire with exclusive `flag: 'wx'` instead of `renameSync` overwrite.
  - **HTTP CSRF & `/open` hardening (`src/host/media-route.ts`, `src/transport/http/router.ts`, `src/transport/http/routes/media.ts`)**: block `Origin: null` and `file://` in `isCrossOriginBlocked` while allowing `dsh-app://`; gate all state-mutating POST routes (except `/open` & `/lease*` which enforce their own envelopes); block executable extensions (`DANGEROUS_OPEN_EXTS`) on `handleOpenFile` unless `reveal=1`; exclude `Downloads` and `tmpdir()` from default `/open` workspace roots.
  - **ACP cancel & Stop+Retry race**: `acpPromptResultToAgyEvent` treats `cancelled`/`canceled` `stopReason` as `ok = false`; `runAcpPrompt` skips `shouldSelfHealAcpResult` and settles aborted when cancelled instead of `failure: null` overwriting `binding.interrupted`; `RunRecording` tracks `isAbortRequested` so rapid Stop + Retry waits cleanly for the dying run instead of colliding or throwing `Err.BUSY`.
  - **Pool/Account/Cleanup**: fire `onAccountUsed` on settled non-aux ACP turns; clear removed Orchestrator seats on disk in `prepareOrchestratorSettingsForAcp` / `syncOrchestratorSettingsFileAt`; enforce `quotaModel`/`avoidAccountIds`/`quotaClear` on `win32 + parallelSameAccount`; detect `parseModelNotRecognized` on `Err.PROCESS_EXIT`/`Err.AGY_ERROR` without double-marking in `retry-policy.ts`; dispose `quotaRefresher` on plugin teardown.

### 中文

- **修复(client)：消除 DOM MutationObserver 全量 O(N) 重复扫描与 `/status` 冗余序列化。**
  - `compaction.ts`、`mermaid-render.ts`、`decisions.ts` 与 `images/scanner.ts` 分别为未命中 `<p>`、已知非 mermaid 代码块（读取 `textContent` 前）、已扫描 Markdown 容器与已稳定图片容器打标跳过，大幅降低长会话历史切换与加载时的渲染进程阻塞。
  - 从 HTTP `/status`（`acpStatus`）移除约 20 KB 的技能描述列表 `availableCommands`，减轻每 3 秒轮询体积。
- **修复(quota)：后台串联刷新不再锁死控制台刷新按钮，`/usage` 改在临时目录启动。**
  - `QuotaService.refreshAccountQuota` 仅在手动刷新（`force === true`）时写入 `refreshingAccounts()`，避免启动 5 秒后的后台串口巡检把按钮与卡片长时间锁在 `刷新中` / `同步中`。
  - `readAgyUsage` 在 `tmpdir()` 下运行 `agy -p /usage`。
- **修复(btw)：修复 `/atw` 旁路提问因 `--mode plan` 与 `--disable-slash-commands` 冲突导致的只读权限被拒。** 改为 `mode: 'default'` + `disableSlashCommands: true` + 显式只读 `--settings` 权限配置（`BTW_READ_ONLY_PERMISSIONS`，拒绝写操作与命令执行）。
- **修复(mcp)：保证桥接重启后反向 MCP `callId` 全局唯一（合并 PR #209，作者 @ZhangjiaxinGZS）。** 使用 `randomUUID()` 替代重启清零的 `callSeq` 计数器。
- **修复(usage)：并发工具切分（cuts 2..N）补发桶结构一致的零增量 usage chunk（Issue #210）。** `RunRecording` 记录已发射的 `cacheRead`/`cacheWrite` 桶键并提供 `zeroDeltaUsageForCut()`，在不改变 1x 总量统计的前提下确保 DSH 回合 token 页脚与缓存桶校验完整，失败无采样场景保持不发射。
- **修复(security,credentials,acp,rotation)：修复 Issue #207 已核实的 P0 与 P1 问题。**
  - **跨进程凭据槽位锁**：修复未过期活锁误穿透覆盖问题，并用原子 `{ flag: 'wx' }` 替代 `renameSync` 抢占覆盖。
  - **HTTP CSRF 与 `/open` 加固**：`isCrossOriginBlocked` 拒绝 `Origin: null` 与 `file://`、放行 `dsh-app://`；对所有写操作路由统一启用 Origin 校验；无 `reveal=1` 时拒绝直接打开可执行文件；`/open` 默认根目录移除 `Downloads` 与 `tmpdir()`。
  - **ACP 取消自愈与 Stop+Retry 竞态**：ACP `cancelled` 不再触发自愈提示词或误以 `failure: null` 覆盖 `binding.interrupted`；`RunRecording` 记录 `isAbortRequested`，快速点击 Stop+Retry 时优雅等待旧进程收尾而不是碰撞或误报 `Err.BUSY`。
  - **账号池与资源清理**：非 aux ACP 成功回合补发 `onAccountUsed`；Orchestrator 清空席位时清理 `settings.json` 中已移除角色键；Windows `parallelSameAccount` 分支严格尊重 `quotaModel`/`quotaClear`；`Err.PROCESS_EXIT`/`Err.AGY_ERROR` 识别未支持模型后不再被 `retry-policy.ts` 二次误标下一账号；插件卸载时调用 `quotaRefresher.dispose()`。

## 0.6.93 (2026-11-25)

### English

- **Fix(mcp): bind reverse-MCP discovery and execution to the model step that started the call (merges PR #208).** Two failures showed up when team sessions ran concurrently:
  - the host projects its model-facing catalog into `GenerateOptions.tools`; rebuilding that catalog from the global registry could hide PTC's `run_code` or advertise tools the model could not execute, so dispatch without the step's `toolSet` answered "unknown tool" for an admitted team tool;
  - associating an ACP process with its most recent session made overlapping calls ambiguous — the same class of problem as #200's `DSH_MCP_SESSION` staleness.
  The bridge now uses the **projected schemas** for discovery and the **originating agent, admitted tool set and cancellation signal** for execution. The process-level association (`acp/mcp-session.ts`) is deleted rather than repaired, which removes the ambiguity instead of narrowing it.
  - Also covered: pending teammate reports leaking into the history digest and the live request, a warm session retaining outdated system instructions, and a previous turn's screenshot being staged again.

### 中文

- **修复(mcp)：把反向 MCP 的发现与执行绑定到**发起调用的那个 model step**（合并 PR #208）。** 团队会话并发时暴露了两类失败：
  - 宿主会把面向模型的目录投影进 `GenerateOptions.tools`；若改从全局注册表重建，可能藏掉 PTC 的 `run_code`，或列出模型无法执行的工具——于是在没有该 step 的 `toolSet` 时派发，会对本已准入的团队工具回"unknown tool"；
  - 把 ACP 进程与"最近一次会话"关联，会让重叠调用变得歧义——这与 #200 的 `DSH_MCP_SESSION` 陈旧是同一类问题。
  现在桥接用**投影后的 schema** 做发现，用**发起方 agent、准入工具集与取消信号**做执行。进程级关联（`acp/mcp-session.ts`）被**删除**而不是修补，从根上消除歧义，而不是收窄它。
  - 一并覆盖：待处理的同侪报告泄漏进历史摘要与实时请求、热会话保留过期的系统指令、上一轮的截图被再次 staging。

## Unreleased

- Bind reverse MCP discovery and execution to the active DSH model step and session, including PTC. Refresh opted-in system instructions on warm turns and keep pending messages and current images separate from recovery history.
- 反向 MCP 桥按会话和当前步骤列出并执行工具，支持 PTC。启用系统提示词转发后，热会话也能收到更新；恢复历史时保留本轮待处理消息与图片的边界。

## 0.6.92 (2026-11-25)

### English

- **Fix(provider): recognise `working-context` and DSH snapshot/catalog sources as harness context, so they no longer break a tool continuation (PR #206 by @hyh48).** `detectContinuation()` decides what it may skip by `isSyntheticHarnessMessage()`, whose source-kind list lagged DSH 0.2.2: a `[Working Context: …]` message (bare, preset-prefixed, or a custom `*-working-context`), a custom `form: 'snapshot' | 'catalog'` producer, or the built-in `working-directory` / `ptc-mode` / `repeat-tool-reminder` / `user-approval` kinds stopped the backward scan at a `role: 'user'` context message, so the tool result underneath looked like a new turn — the same preemption/abort loop as #205. The kinds are now a Set, custom presets are suffix-matched, and an arbitrary `[Working Context:` producer without a recognised kind is caught by a text fallback; actionable sources (`goal`, `schedule`, `webhook`, `subagent-settled`, `dsh-mnemon`, plugin notices) stay non-synthetic. Merged together with its regression suite (working-context hops, custom snapshot/catalog, actionable-source boundaries, live-run continuity).

### 中文

- **修复(provider)：把 `working-context` 与 DSH 的 snapshot/catalog 来源识别为 harness 上下文，不再打断工具续跑（PR #206，作者 @hyh48）。** `detectContinuation()` 依赖 `isSyntheticHarnessMessage()` 决定可跳过哪些消息，而后者的 source kind 列表落后于 DSH 0.2.2：`[Working Context: …]`（裸 kind、preset 前缀或自定义 `*-working-context`）、自定义 `form: 'snapshot' | 'catalog'` 生产者、以及内置 `working-directory` / `ptc-mode` / `repeat-tool-reminder` / `user-approval` 都会让反向扫描停在这条 `role: 'user'` 上下文消息上，底下的工具结果被当成新回合——与 #205 相同的抢占/取消循环。现在 kind 收敛为 Set，自定义 preset 用后缀匹配，无法识别 kind 但以 `[Working Context:` 开头的生产者由文本兜底识别；可执行来源（`goal`、`schedule`、`webhook`、`subagent-settled`、`dsh-mnemon`、插件通知）仍保持非 synthetic。连同其回归套件一起合并（working-context 续跑、自定义 snapshot/catalog、可执行来源边界、live run 连续性）。

## 0.6.91 (2026-11-25)

### English

- **Fix(provider): a harness lifecycle hop must never preempt the run that produced it (issue #205).** Two independent paths caused the `!samePrompt` → `requestAbort()` cancel loop. (1) `detectContinuation()` stopped at a trailing `system`/`developer` message (mid-turn system-prompt / tool-registry refresh), so a tool result underneath looked like a fresh turn; those roles cannot be a human boundary and are now skipped. (2) The interruption notice injected on preemption was stored in the duplicate-debounce baseline, so the notice-free replay of the same hop compared unequal; `promptIdentity()` now canonicalises both sides and `hasNewHumanTask()` gates steer preemption — no new typed (or media) turn means resume the cut span (`lastCutIndex + 1`) instead of aborting, and BUSY only when nothing has been cut yet.
- **Feat(orchestrator): role whitelists and resident-ACP settings (issue #204).** The Planner/Executor dropdowns now filter by agy's own `orchestrator-model-roles` (verified in the 1.5.15 binary: planner = Neon/Carbon/Argon/Opus 5.5, executor = Hydrogen/Sonnet 5.5); a configured out-of-list value still renders so the control never lies. ACP has no `--settings`, so a customized orchestrator previously forced the batch CLI. It now stays on the resident ACP path: `prepareOrchestratorSettingsForAcp()` merges the payload into `<home>/.gemini/antigravity-cli/settings.json` (atomic, preserves unrelated keys, refuses to touch an unparsable file) and tags the ACP process key with the seats, so a server started under different seats is never reused; a failed merge falls back to CLI `-p --settings`. Free-form `agySettings` still use the CLI, because persisting them would outlive one call.
- **Fix(credentials): complete the #203 envelope fix on the read paths that bypassed `parseCredentialDoc`.** `extractRefreshToken()` now unwraps `go-keyring-base64:` before matching, instead of returning the base64 blob as a "token"; the external-sign-in guard gained a regression test that feeds it a wrapped foreign grant. No behaviour change for plain JSON writers.

### 中文

- **修复(provider)：Harness 生命周期消息不得抢占产生它的运行（issue #205）。** 两条独立路径共同造成 `!samePrompt` → `requestAbort()` 取消循环：① `detectContinuation()` 遇到尾部 `system`/`developer` 消息（回合中的 system-prompt / tool-registry 刷新）就停止，底下的工具结果被当成新回合；这两种角色不可能是人类边界，现予跳过。② 抢占时注入的中断提示被写入去重基线，同一跳的无提示重放必然不等；`promptIdentity()` 现统一两侧规范形，`hasNewHumanTask()` 决定是否允许抢占——没有新的用户输入（文字或媒体）就沿 `lastCutIndex + 1` 续跑，只有尚未切出 span 时才 BUSY。
- **特性(编排器)：角色白名单与常驻 ACP 设置（issue #204）。** Planner/Executor 下拉按 agy 自带 `orchestrator-model-roles` 过滤（1.5.15 二进制实测：planner = Neon/Carbon/Argon/Opus 5.5，executor = Hydrogen/Sonnet 5.5）；手配的白名单外值仍会显示，控件不撒谎。ACP 没有 `--settings`，此前自定义编排器只能绕开常驻 ACP 走 CLI。现在保留 ACP：`prepareOrchestratorSettingsForAcp()` 把 payload 原子合并进 `<home>/.gemini/antigravity-cli/settings.json`（保留无关字段，文件不可解析则放弃），并把 seats 作为 ACP 进程 key 的一部分（`settingsTag`），换过配置的旧进程永不被复用；合并失败回退 CLI `-p --settings`。用户自由 `agySettings` 仍走 CLI，避免把单次调用设置持久化到每个账号。
- **修复(凭据)：补齐 #203 信封修复中绕过 `parseCredentialDoc` 的读取路径。** `extractRefreshToken()` 现在先解 `go-keyring-base64:` 再匹配，不再把 base64 串当 token 返回；外部登录守卫新增「信封包裹的外部 grant」回归用例。纯 JSON 写入方行为不变。

## 0.6.90 (2026-11-25)

### English

- **Fix(stream): hold an unterminated `[label](file:///…)` link across stream chunks, so file links render blue (fixes #202).** DSH refuses the `file:` scheme, so `normalizeFileLinks()` rewrites `[label](file:///p)` to `[label](/p)` before the renderer sees it. That rewrite needs the **whole** link: when a chunk boundary fell inside `[label](file:///…`, the fragment was not yet a link, the rewrite missed it, and the reply showed plain black text instead of a clickable file link. Short links only worked when they happened to fit inside one chunk.
  - The streaming path now holds the unterminated tail in `pendingLinkFrag` (bounded: a lone `[` far from the tail is emitted rather than buffered for ever) and flushes it if the stream ends before the `)` arrives. Complements the two existing cross-chunk buffers (quota banners, `<agent-embed>` tags).

### 中文

- **修复(流式)：跨 chunk 暂存未闭合的 `[label](file:///…)` 链接，让文件链接正常显示为蓝色（修复 #202）。** DSH 拒绝 `file:` 协议，所以 `normalizeFileLinks()` 会在渲染前把 `[label](file:///p)` 改写成 `[label](/p)`。这个改写需要**完整**的链接：当 chunk 边界恰好落在 `[label](file:///…` 中间时，该片段还不是链接、改写没有命中，回复便显示成不可点击的黑色文字；只有短链接碰巧落在同一个 chunk 里才正常。
  - 流式路径现在用 `pendingLinkFrag` 暂存未闭合的尾部（**有界**：远离尾部的孤立 `[` 直接输出，不会无限缓存），并在流结束时把暂存内容 flush 出来。这与既有的两层跨 chunk 缓冲（配额横幅、`<agent-embed>` 标签）互补。

## 0.6.89 (2026-11-25)

### English

- **Fix(credentials): unwrap the `go-keyring-base64:` envelope before parsing a credential document (fixes #203).** The Windows Credential Manager entry (`gemini:antigravity`) written by the **Antigravity desktop app** carries a `go-keyring-base64:` prefix in front of the base64 JSON. `parseCredentialDoc()` called `JSON.parse(raw)` directly, so that document looked like garbage and was rejected — which meant the `respectExternalSignIn` guard **could not see the desktop sign-in it was supposed to protect**, and the slot was overwritten anyway (the desktop switched back to the DSH primary ~55 minutes later, on the OAuth refresh).
  - The unwrapper already existed (`unwrapGoKeyringPayload`) but only runtime/ could reach it. It now lives in `common/go-keyring.ts` (the one place that knows the envelope), with `runtime/agy/keychain.ts` re-exporting it so existing imports are unchanged — `domain/` must not import `runtime/`.
  - Tests cover: prefixed payload parses, plain JSON still parses, surrounding whitespace tolerated, malformed base64 still returns null.

### 中文

- **修复(凭证)：解析凭据文档前先解包 `go-keyring-base64:` 信封（修复 #203）。** **Antigravity 桌面版**写入 Windows 凭据管理器（`gemini:antigravity`）的内容，会在 base64 JSON 前面带一个 `go-keyring-base64:` 前缀。`parseCredentialDoc()` 直接 `JSON.parse(raw)`，于是这份文档被当作垃圾丢弃——这意味着 `respectExternalSignIn` 守卫**看不到它本该保护的那次桌面版登录**，槽位照样被覆写（桌面版约 55 分钟后在 OAuth 刷新时切回 DSH 主账号）。
  - 解包函数本来就有（`unwrapGoKeyringPayload`），但只有 runtime 层能访问。现下沉到 `common/go-keyring.ts`（唯一知道该信封的地方），由 `runtime/agy/keychain.ts` 重新导出，既有导入不变——因为 `domain/` 不应依赖 `runtime/`。
  - 测试覆盖：带前缀可解析、纯 JSON 仍可解析、前后空白容忍、非法 base64 仍返回 null。

## 0.6.88 (2026-11-25)

### English

- **Feat(context-transfer): inline-first up to 150 KB + hybrid tail-inline / head-archive delivery.** Raises `contextTransferFileAboveBytes` from 55 KB to 150,000 B (keeping 95%+ of real long sessions directly inlined without triggering `read_file`'s 46 KB truncation), deducts `liveRequestBytes` to guarantee safety under `agy`'s 192 KB single-message cap (also verified on ACP `embeddedContext` blocks in `agy 1.5.15`), and splits oversized histories cleanly at turn boundaries so the newest turns stay inlined (`[RECENT CONVERSATION]`) while only older overflow spills to a `.md` archive with zero duplication.
- **Fix(context-transfer,acp): unify `A→B→A` foreign catch-up with first-contact delivery & pre-mount `--add-dir` on ACP spawn.** Removes the 8,000-char ceiling on returning `foreign` digests so switching back to an earlier account catches up with the same 660K / 150 KB inline-first / hybrid-archive pipeline; persistent `agy acp` children now pre-mount `<state>/context-transfer` and `<state>/media` (plus custom `mediaDir`) via `--add-dir` so resumed/loaded sessions in non-`skip` modes match CLI read permissions.
- **Fix(media): chronological in-place historical attachments on account switches.** When building `first` or `foreign` digests, unseen attachments from earlier user turns are staged to `media/` and annotated in-place under their owning historical `User:` turn rather than being re-attached as current-turn ACP `inlineImages`; only current-turn `trailingUser` attachments travel live.
- **Fix(sessions): preserve watermark on unconsumed failures & add `[watermark-drop]` diagnostics.** `persistFailureBinding` no longer advances `lastMessageCount` on non-interrupted failures (`RATE_LIMIT`, `NETWORK`, `OVERLOADED`, `PROCESS_EXIT`), preventing retries or `A→B→A` returns from skipping foreign catch-up digests; `writeSuccessBinding` and `persistBindingOnResult` log `[watermark-drop]` metadata if a binding drops from `>= 5` to `<= 2`.

### 中文

- **新增(上下文交接)：150 KB 全量内联优先 + 超限「尾内联 / 头落盘」零重复切分。** 将 `contextTransferFileAboveBytes` 默认值从 55 KB 提升至 150,000 B（绝大多数长会话切号后直接全量进入新号首轮上下文，不再受 `read_file` 46 KB 单次截断影响）；严格扣除 `liveRequestBytes` 以守住 `agy` 192 KB 单消息上限（已实测 `agy 1.5.15` 下 ACP `embeddedContext` 同样在 192 KB 截断）；超长历史按回合边界零重复切分，近期回合保留在 `[RECENT CONVERSATION]` 内联区，仅更早溢出段落落盘 `.md`。
- **修复(上下文交接,acp)：统一 `A→B→A` 切回增量与首次切号通道，并对齐 ACP `--add-dir` 预挂载。** 移除切回旧号时 `foreign` 摘要的 8,000 字符硬限，与首次切号共用 660K / 150 KB 内联优先与混合落盘通道；常驻 `agy acp` 进程启动时同步通过 `--add-dir` 预挂 `<state>/context-transfer` 与 `<state>/media`（含自定义 `mediaDir`），消除非 `skip` 模式下续跑读盘权限差异。
- **修复(多模态附件)：切号历史附件按时间线原位还原，与本轮附件隔离。** 生成 `first` / `foreign` 摘要时，历史用户回合的未发送附件落盘 `media/` 后以客观路径注释原位写入对应历史 `User:` 行，不再作为本轮 ACP `inlineImages` 塞给模型；仅当前轮 `trailingUser` 新附图片/文件走本轮直传。
- **修复(会话水位)：未实质消费失败不再误推水位，并补充 `[watermark-drop]` 诊断日志。** `persistFailureBinding` 在 `RATE_LIMIT` / `NETWORK` / `OVERLOADED` / `PROCESS_EXIT` 等非中途中断失败时保持原 `lastMessageCount`（无旧绑定时保持 `0`），避免重试或切回漏发增量摘要；`writeSuccessBinding` 与 `persistBindingOnResult` 观测到水位从 `>= 5` 突降至 `<= 2` 时输出脱敏 `[watermark-drop]` 诊断日志。

## 0.6.87 (2026-11-25)

### English

- **Refactor(translation): extract the four pure helpers.** `translation/service.ts` sat at 599/600 lines. `failureText` / `mapCode` / `emptyResult` / `sameModel` are stateless (error mapping, empty result, provider-qualified model compare), so they now live in `translation/helpers.ts`; the service is back to 567 lines. No behaviour change — the existing suite is the net.
- **Docs: the refactor backlog now also records duplicate implementations, not just oversized files.** First entry: **`delay()` is redefined in 13 files**, and they are *not* all equivalent (some take an `AbortSignal`, and on abort they resolve rather than reject). The note spells out the safe way to converge them: verify each semantics first, never replace them all with "the most similar one".

### 中文

- **重构(翻译)：抽出四个纯 helper。** `translation/service.ts` 一直贴着 599/600 行。`failureText` / `mapCode` / `emptyResult` / `sameModel` 都是无状态工具（错误映射、空结果、带 provider 前缀的模型名比较），现移入 `translation/helpers.ts`，服务主体回到 567 行。行为不变——既有测试就是回归网。
- **文档：重构待办现在也记录重复实现，而不只是超大文件。** 第一条：**`delay()` 在 13 个文件里各写一遍**，而且它们**并不等价**（部分接受 `AbortSignal`，且 abort 后是 resolve 而非 reject）。清单写明了安全收敛方式：先逐个确认语义，**不要**一次性换成"最像的那个"。

## 0.6.86 (2026-11-25)

### English

- **Feat(btw): the `/agy-btw` command can now be turned off (fixes #201).** v0.6.80 already renamed the command off the bare `/btw` (which had collided with `@michengai/dsh-btw`). This adds the second half of that request: a `btwEnabled` switch (default **on**) in **Settings → Runtime controls**, with `/status` reporting it and the config route accepting it as a boolean. When off, the command is not registered at all, so a user who prefers a dedicated side-question plugin has no second entry. Read at registration time, so the change takes effect on the next start.
- **Note for the report:** the stronger suggestion — "make `btw` a standalone thing with any backend model, not limited to agy" — is a product direction, not a bug. This plugin's `/agy-btw` exists because it reuses the agy account/model plumbing; a backend-agnostic side-question tool is a different product. The opt-out means the two can coexist without competing.

### 中文

- **特性(btw)：`/agy-btw` 命令现在可以关闭（修复 #201）。** v0.6.80 已把命令从裸名 `/btw` 改走（原先与 `@michengai/dsh-btw` 撞名）。这次补上该诉求的第二半：**设置 → 运行时控制** 里的 `btwEnabled` 开关（默认**开启**），`/status` 会返回它，配置路由按布尔接受它。关闭时命令**完全不注册**，偏好专用旁问插件的用户不会多出一个入口。开关在注册时读取，下次启动生效。
- **关于报告里更强的建议**（"把 btw 做成独立工具、后端模型不限 agy"）：那是产品方向而非缺陷。本插件的 `/agy-btw` 之所以存在，是因为它复用 agy 的账号/模型链路；一个"后端无关"的旁问工具是另一个产品。提供关闭开关后，两者可以共存而不互相竞争。

## 0.6.85 (2026-11-25)

### English

- **Feat(commands): add top-level `/a*` quick slash command suite (#197 companion).** Exposes `/aplan` (one-shot read-only `--mode plan` guard without changing session settings), `/agoal`, `/agrill`, `/aboost`, `/aswarm`, `/ateamwork`, `/aschedule`, `/abrowser`, `/acmd`, `/acompact`, `/afork`, and `/alearn`, plus side-channel `/atw` and `/tsl`, across DSH slash completions, ACP `available_commands_update`, `/agy help`, and a dedicated Quick Slash Commands card in the Features & UI settings tab (4-locale i18n parity).
- **Feat(acp): route `isAux` background turns through the persistent `agy acp` pool & close ephemeral sessions.** Translation, title, compaction, and `/atw` turns reuse warm `agy acp` processes when `--settings`/`--json-schema` are absent and release temporary ACP sessions via `session/close` on settlement; `AccountQuotaRefresher` also defers background probes while turns are active.
- **Fix(mcp-bridge): complete dynamic ACP session routing via `X-DSH-Proc` / `DSH_MCP_PROC` (closes #200).** Persistent ACP children register their live DSH session per active turn so bridged tools stay bound to the right conversation even across pooled reuse.
- **Fix(auth/quota): Windows CLI token freshness gate before spawning secondary accounts & `agy` `--version` Windows slot handling (closes #199).** Brings short-lived tokens into the safety window before spawning CLI quota/run turns so secondary accounts do not fall back to interactive OAuth.
- **Docs & UI screenshots:** Refreshed privacy-masked console screenshots (`console.png`, `models-orchestrator.png`, `settings.png`, `runtime-ecosystem.png`, `btw-dock.png`, `model-picker.png`) covering the 4-tab console, Orchestrator config, `/atw` dock, and `/a*` commands, and updated README / `CONFIGURATION.md` / `ARCHITECTURE.md` / `KNOWN-GAPS.md`.

### 中文

- **新增(命令)：完整支持顶级 `/a*` 快捷斜杠命令族（#197 联动）。** 在 DSH 输入补全、ACP `available_commands_update`、`/agy help` 与「功能与界面」设置卡片中新增 `/aplan`（单次只读 `--mode plan` 守卫，不改动会话全局权限）、`/agoal`、`/agrill`、`/aboost`、`/aswarm`、`/ateamwork`、`/aschedule`、`/abrowser`、`/acmd`、`/acompact`、`/afork`、`/alearn`，与旁路 `/atw`、`/tsl` 一并覆盖 4 语言词典。
- **新增(acp)：`isAux` 辅助回合默认复用持久化 `agy acp` 进程池并主动释放临时会话。** 翻译、标题、压缩与 `/atw` 在无需 `--settings`/`--json-schema` 时统一复用常驻 `agy acp` 进程，结束时调用 `session/close` 回收临时会话；后台配额刷新（`AccountQuotaRefresher`）自动避让活跃对话回合。
- **修复(mcp-bridge)：补齐常驻 ACP 下的 `X-DSH-Proc` / `DSH_MCP_PROC` 动态会话路由（修复 #200）。** 复用中的 `agy acp` 子进程在每次回合绑定当前 DSH 会话，避免跨会话串台或找不到 live session。
- **修复(auth/quota)：Windows 启动备用账号 CLI 前的令牌新鲜度门控（修复 #199）。** 在安全窗口外自动先行刷新 token，避免次账号 CLI 回退弹出浏览器登录。
- **文档与截图更新：** 使用脱敏演示数据（昵称与邮箱胶囊高斯模糊打码）重拍 4 标签控制台、Orchestrator 配置、`/atw` 旁路问答卡片、运行与生态页、`agy 1.5.16` 模型选择器及 `/a*` 快捷命令设置面板截图，并同步更新中英文 README、配置、架构与已知限制文档。

## 0.6.84 (2026-11-24)

### English

- **Refactor(mapper): extract the running-tool fallback formatter.** `event-mapper.ts` sat at the 600-line budget (599), where every new behaviour meant deleting a comment to fit. `formatRunningToolFallback` is a pure function of (tool name, args) with no mapper state, so it now lives in `running-tool-fallback.ts`; the mapper is back to 575 lines. Behaviour is unchanged — the existing suite is the regression net.
- **Docs: record the critical-module backlog** in `.spec/refactor-backlog.md`. Eight more modules sit at 595–599 lines (`translation/service`, `subagent/tracker`, `background/watcher`, `acp/pool`, `acp/client`, `AccountsPanel`, `host/adapter`, `credentials/slot`). Sitting that close to the cap is a signal of too many responsibilities, not of "a few lines short", so the backlog names the extractable part of each and the order to take them (pure functions → stateless branches → stateful collaborators), one concept per change.

### 中文

- **重构(mapper)：抽出运行中工具的兜底文案生成器。** `event-mapper.ts` 一直贴着 600 行上限（599），每次新增行为都要靠删注释腾位置。`formatRunningToolFallback` 是只依赖（工具名, 参数）、不碰 mapper 状态的纯函数，现移入 `running-tool-fallback.ts`，主文件回到 575 行。行为不变——既有测试就是回归网。
- **文档：记录临界模块待办**（`.spec/refactor-backlog.md`）。另有 8 个模块在 595–599 行之间（`translation/service`、`subagent/tracker`、`background/watcher`、`acp/pool`、`acp/client`、`AccountsPanel`、`host/adapter`、`credentials/slot`）。贴着上限是"职责过多"的信号，而不是"只差几行"，所以清单为每个模块点名可抽出的部分与推进顺序（纯函数 → 无状态分支 → 有状态协作），一次只动一个概念。

## 0.6.83 (2026-11-24)

### English

- **Fix(mirror): unwrap the always-load bridge tool names (`mcp_dsh-tools-<port>_<tool>`), so `todo_write` / `progress_update` projections work again (fixes half of #200).** 0.6.78 marks bridged tools with `_meta['antigravity/alwaysLoad']`, and agy 1.5.x then registers them as **direct-call** names with a single underscore and a random port. `unwrapMcpTool()` only knew `call_mcp_tool` and the double-underscore `mcp__<server>__<tool>` form, so it returned the full name unchanged: the `todo_write` → DSH task-panel projection missed its `effTool === 'todo_write'` branch, and mirrored step titles leaked `mcp_dsh-tools-53591_todo_write` to the UI. The bridge prefix is now unwrapped (server kept, real tool name restored).
- **Fix(models): refresh the lineup to agy 1.5.16 — `Gemini 4 Carbon` is back, and the orchestrator slugs were renamed.** 1.5.16 lists `gemini-4-carbon-{low,medium,high}` again, replaces `gemini-pro-orchestrator-g1-pro` with `gemini-pro-orchestrator-argon`, and adds a bare `gemini-pro-orchestrator`. The offline lineup and its fixture now mirror all 27 ids (cross-checked against `agy models` and the ACP `models.availableModels` payload).

### 中文

- **修复(镜像)：拆解急加载桥接工具名（`mcp_dsh-tools-<port>_<tool>`），恢复 `todo_write` / `progress_update` 投影（修复 #200 的一半）。** 0.6.78 给桥接工具加了 `_meta['antigravity/alwaysLoad']`，agy 1.5.x 于是把它们注册为**直调**名：单下划线 + 随机端口。`unwrapMcpTool()` 只认 `call_mcp_tool` 与双下划线 `mcp__<server>__<tool>`，遇到新形态原样返回：`todo_write` → DSH 任务面板投影匹配不到 `effTool === 'todo_write'` 分支，镜像步骤标题也把 `mcp_dsh-tools-53591_todo_write` 暴露到 UI。现在桥接前缀会被拆解（保留 server、还原真实工具名）。
- **修复(模型)：模型列表刷新到 agy 1.5.16——`Gemini 4 Carbon` 回归，编排器 slug 改名。** 1.5.16 重新列出 `gemini-4-carbon-{low,medium,high}`，用 `gemini-pro-orchestrator-argon` 取代 `gemini-pro-orchestrator-g1-pro`，并新增裸名 `gemini-pro-orchestrator`。离线列表与测试基准已同步到全部 27 个 id（与 `agy models`、ACP 的 `models.availableModels` 双向核对）。

## 0.6.82 (2026-11-24)

### English

- **Fix(quota): the CLI safety gate now inspects the credential agy actually loads (fixes #199).** The #160 gate exists to stop us spawning agy with a token that is about to expire. On Windows it read `getStoredToken()`, whose precedence prefers the durable `.primary-credential.json` mirror **we** write — but agy loads the Credential Manager entry `gemini:antigravity`. So the gate could pass a token agy never sees, agy hit its 10s keyring timeout, and fell back to **interactive OAuth** — exactly the symptom #160 was meant to remove. The gate now resolves its source per platform (`cliTokenSource`): Windows system-HOME primary → the slot; everywhere else → the stored token (which already *is* what agy loads). Measured by the reporter: 7 browser popups in 763 polls (1.5%, down from 7.9% but not zero); this closes the remaining structural path on Windows.

### 中文

- **修复(配额)：CLI 安全守卫现在检查 agy **实际**加载的那个凭证（修复 #199）。** #160 的守卫是为了避免用即将过期的 token 去 spawn agy。在 Windows 上它读的是 `getStoredToken()`，其优先级偏向**我们自己**写的 `.primary-credential.json` 镜像——而 agy 加载的是凭据管理器里的 `gemini:antigravity`。于是守卫可能放行一个 agy 根本看不到的 token，agy 命中 10 秒 keyring 超时后回退到**交互式 OAuth**——正是 #160 想消除的现象。现在守卫按平台解析来源（`cliTokenSource`）：Windows 系统 HOME 主账号 → 槽位；其他平台 → 存储的 token（它本来就等于 agy 会加载的那个）。报告者实测：763 次轮询 7 次弹窗（1.5%，已从 7.9% 降下来但未归零）；本次修复关掉了 Windows 上残留的这条结构性路径。

## 0.6.81 (2026-11-24)

### English

- **Fix(settings): the reverse MCP bridge is now reachable — it had no UI, no settable HTTP key, and a hand-edited overrides file that never applied (fixes #196).** `mcpBridge` (experimental, default off) lets agy call this plugin's DSH tools (`read` / `write` / `edit` / `skill` / … ) instead of only its own. In practice nobody could turn it on:
  - the settings panel had no switch for it (`mcpBridge` did not appear in the client bundle at all),
  - `POST /plugins/agy-link/config { key: "mcpBridge" }` answered `400 key not settable` because the key was missing from the route allow-list,
  - editing `runtime-overrides.json` by hand did not take effect.
  It is now a normal boolean setting: a switch in **Settings → Runtime controls**, an allowed (boolean-validated) config route key, and `mcpBridge` reported by `/status` so the panel can render its state. Still off by default and still marked experimental.

### 中文

- **修复(设置)：反向 MCP 桥现在有入口了——此前没有 UI、HTTP 键不可设、手改 overrides 也不生效（修复 #196）。** `mcpBridge`（实验性，默认关闭）让 agy 能调用本插件的 DSH 工具（`read` / `write` / `edit` / `skill` 等），而不只是它自己的原生工具。但实际没人能打开它：
  - 设置面板没有对应开关（`mcpBridge` 在客户端产物里根本不出现）；
  - `POST /plugins/agy-link/config { key: "mcpBridge" }` 返回 `400 key not settable`，因为该键不在路由白名单里；
  - 手改 `runtime-overrides.json` 不会生效。
  现在它是正常的布尔设置：**设置 → 运行时控制** 里的开关、配置路由允许（并按布尔校验）的键、以及 `/status` 会返回 `mcpBridge` 供面板渲染状态。仍然默认关闭，仍然标注实验性。

## 0.6.80 (2026-11-24)

### English

- **Fix(commands): the side-question command is now `/agy-btw`, so it no longer collides with the community plugin `@michengai/dsh-btw` (fixes #197).** 0.6.78 registered a **bare** `/btw` command. DSH's command table de-duplicates by name within a scope and the later registrant throws, so anyone who also had `@michengai/dsh-btw` installed lost that plugin entirely (`command "btw" is already registered`). The command and its copy now live in this plugin's own namespace — `/agy-btw <question>`, `/agy-btw copy|clear|help`, `--model` / `--effort` all unchanged. **This is a command rename:** `/btw` becomes `/agy-btw`.
  - A bare command name can never be safe here: the community plugin has used `btw` since long before 0.6.78, and DSH offers no conflict negotiation. Everything in this plugin's own namespace (`/agy …`, `/tsl …`) is prefixed for exactly this reason.

### 中文

- **修复(命令)：旁路问答命令改为 `/agy-btw`，不再与社区插件 `@michengai/dsh-btw` 撞名（修复 #197）。** 0.6.78 注册了**裸名** `/btw`。DSH 的命令表在同一 scope 内按名字去重，后注册者直接抛错，于是同时装了 `@michengai/dsh-btw` 的用户会让那个插件整体失效（`command "btw" is already registered`）。命令与其文案现在都收进本插件自己的命名空间——`/agy-btw <问题>`、`/agy-btw copy|clear|help`，`--model` / `--effort` 全部不变。**这是一次命令改名：`/btw` → `/agy-btw`。**
  - 裸名在这里永远不可能安全：社区插件远在 0.6.78 之前就在用 `btw`，而 DSH 没有冲突协商机制。本插件自有命名空间（`/agy …`、`/tsl …`）加前缀正是这个原因。

## 0.6.79 (2026-11-24)

### English

- **Fix(telemetry): the one-shot and warm-translation spawn paths now honour `disableTelemetry` (merges PR #195, #198).** `buildAgyEnv` only injects `DO_NOT_TRACK` / `DISABLE_TELEMETRY` / `GOOGLE_CLOUD_DISABLE_TELEMETRY` / `ANTIGRAVITY_DISABLE_TELEMETRY` when the caller passes `telemetryFlags`, and otherwise **actively removes** them. Two paths forgot: `runAgyOnce` (ask tool, titles) and `TranslationWorkerPool.ensureWorker`, which hard-coded `telemetryFlags: false`. So with `disableTelemetry` defaulting to `true`, agy's built-in Clearcut client still reported to `play.googleapis.com` from those processes.
  - Measured on the reporter's host (agy 1.5.5): a long session's telemetry batch is several MB, the client has a hard-coded 30s timeout, and on timeout it **re-sends the same batch every 5s** with no backoff and no drop — 35.08s per wave for hours, ~0.46–0.51 Mbps of steady outbound per process, Send-Q backlog of 2–3 MiB, and RTT to Google rising from 110–140 ms to 500–1890 ms, which slows the real model endpoints.
  - The warm translation worker is the worst case: it lives across many translation turns, so telemetry accumulates. Both paths now pass `cfg.disableTelemetry` like every other spawn site; `disableTelemetry: false` is unchanged.
- **Fix(one-shot): tail the agy log when a silent non-zero exit happens** (same PR #195), so a failure with no stdout/stderr still arrives with diagnosable context.
- **Feat(client): copy an image straight to the clipboard (merges PR #194).** The media lightbox gains a **Copy Image** action and `Cmd/Ctrl+C` support. PNG is written losslessly through `ClipboardItem`; other formats (webp/jpg/svg/gif/avif) are rasterised to PNG first, because Electron's Async Clipboard API only accepts PNG reliably. Failures return `{ok, error}` instead of throwing, and the new copy is localised in all four languages.

### 中文

- **修复(遥测)：一次性调用与常驻翻译 worker 也遵守 `disableTelemetry`（合并 PR #195、#198）。** `buildAgyEnv` 只有在调用方传 `telemetryFlags` 时才注入 `DO_NOT_TRACK` / `DISABLE_TELEMETRY` / `GOOGLE_CLOUD_DISABLE_TELEMETRY` / `ANTIGRAVITY_DISABLE_TELEMETRY`，否则会**主动删除**它们。有两条路径漏了：`runAgyOnce`（ask 工具、标题）与 `TranslationWorkerPool.ensureWorker`（写死 `telemetryFlags: false`）。于是 `disableTelemetry` 虽默认 `true`，这两个进程里 agy 内置的 Clearcut 客户端仍在向 `play.googleapis.com` 上报。
  - 报告者主机（agy 1.5.5）实测：长会话单批遥测数 MB，客户端硬编码 30 秒超时，超时后**固定每 5 秒重发同一批**、无退避也不丢弃——35.08 秒一波可持续数小时，每进程常驻 ~0.46–0.51 Mbps 出站，Send-Q 积压 2–3 MiB，到 Google 的 RTT 从 110–140ms 升到 500–1890ms，并拖慢真正的模型端点。
  - 常驻翻译 worker 是最坏形态：它跨多个翻译回合存活，遥测会持续累积。两条路径现在都像其他 spawn 点一样传 `cfg.disableTelemetry`；`disableTelemetry: false` 时行为不变。
- **修复(一次性调用)：静默非零退出时也会 tail agy 日志**（同一 PR #195），让"没有 stdout/stderr 的失败"也带上可诊断信息。
- **特性(客户端)：图片可直接复制到剪贴板（合并 PR #194）。** 媒体灯箱新增 **复制图片** 动作并支持 `Cmd/Ctrl+C`。PNG 经 `ClipboardItem` 无损写入；其他格式（webp/jpg/svg/gif/avif）先栅格化为 PNG，因为 Electron 的异步剪贴板 API 只有 PNG 稳定可用。失败时返回 `{ok, error}` 而不抛异常，新增文案四语言齐全。

## 0.6.78 (2026-11-24)

### English

- **Feat(btw): add native `/btw` read-only streaming side questions (`BtwService`, `BtwDock`, and HTTP SSE routes).** Submit `/btw <question>` in DSH at any time (even mid-turn) without interrupting the main conversation or polluting its history. Runs via `agy --mode plan --disable-slash-commands` with `<session_context>` + `<live_run_progress>`, streams answers and read-only tool calls into a dismissible `BtwDock` card above the composer (`Esc` to cancel/dismiss, `< 1/N >` history navigation, follow-up input, and `+ New` thread), and exposes configurable `btwModel` (preferring `gemini-4-hydrogen` → `gemini-3.8-flash`) and `btwEffort` (default `medium`) in **Settings → Features & UI**.
- **Feat(console): reorganize the Antigravity settings console into 4 tabs and add Orchestrator Planner/Executor selectors.** Separates **Accounts & Quota**, **Models & Orchestrator**, **Features & UI**, and **Runtime & Ecosystem**; adds `orchestratorPlannerModel`/`Effort` and `orchestratorExecutorModel`/`Effort` controls, updates the model lineup (`agy 1.5.15`), and wires `todo/write` projection for `update_steps`/`todo_write` while keeping non-error checklist cards silent in the chat stream (surfaces errors if any).
- **Fix(quota, warmup, credentials, host):** Link shared-group Google/Argon quotas and pointers, auto-rotate accounts when `agy` emits a quota banner with `end_turn` (#183), respect external standalone `agy` sign-in on slot recovery, guard MCP array schemas and prune legacy bridge entries (#188, #192), and avoid unsafe `session.append`.

### 中文

- **特性(btw)：新增与 `agy` 对齐的 `/btw` 旁路只读流式提问（`BtwService`、`BtwDock` 与 HTTP SSE 通道）。** 主回合运行期间也可随时输入 `/btw <问题>`，不打断主对话且不污染主会话历史；底层以 `agy --mode plan --disable-slash-commands` 携 `<session_context>` 与 `<live_run_progress>` 运行，在输入框上方 `BtwDock` 卡片内流式展示答案与只读工具调用（支持 `Esc` 取消/收起、`< 1/N >` 翻页、底部追问与 `+ 新提问`），并在控制台「设置 → 插件 → Antigravity → 功能与界面」提供 `btwModel`（默认优先 `gemini-4-hydrogen` → `gemini-3.8-flash`）与 `btwEffort`（默认 `medium`）配置。
- **特性(控制台)：将 Antigravity 设置台重构为 4 个标签页并支持编排器模型/思考档配置。** 拆分为**账号与配额**、**模型与编排**、**功能与界面**、**运行与生态**；支持配置 `orchestratorPlannerModel`/`Effort` 与 `orchestratorExecutorModel`/`Effort`，同步更新 `agy 1.5.15` 模型目录，并将 `update_steps`/`todo_write` 静默投影至 DSH 原生任务面板（聊天流不再渲染冗余的正常检查清单卡片，仅报错时提示）。
- **修复(配额、预热、凭据与宿主)：** 联动共享分组的 Google/Argon 配额与账号指针；`agy` 以 `end_turn` 输出配额横幅时自动换号（#183）；槽位恢复时尊重外部独立 `agy` 登录态；加固 MCP 数组 schema 并清理无 PID 遗留桥接项（#188、#192）；避免不安全的 `session.append` 调用。

## 0.6.77 (2026-11-24)

### English

- **Fix(settings): ticking a model that was in `hiddenModels` now un-hides it (merges PR #193).** `hiddenModels` was written by the old visibility toggles; the tick-list panel then managed `selectedModels`, so a model present in **both** lists could not be selected at all — and ticking it changed nothing. The panel now removes a model from `hiddenModels` when it is ticked, so the two lists can no longer disagree.
- **Fix(pool): heal a learned model refusal once a later quota refresh lists the model (merges PR #191).** `markModelUnsupported` is learned from agy's "model X is not recognized"; the pool then treated that as final for the account until the host restarted. agy also answers that way when it merely **failed to load its model list** (TLS handshake timeout), so one bad network moment could bench a model for the whole session. A quota refresh that lists the model now clears the refusal.
- **Fix(warmup): detect and retry quota windows that never activate (merges PR #190).** Warmup reported success while the window stayed at 100% and every sync slid the reset time forward again — because the probe hit agy's `print timeout` with `num_turns: 0` (`MCP: 8 server(s) still connecting after 1m0s: dsh`). The probe now recognises that outcome as a failed activation and retries instead of reporting success.

### 中文

- **修复(设置)：勾选原本在 `hiddenModels` 里的模型会把它取消隐藏（合并 PR #193）。** `hiddenModels` 是旧可见性开关写入的，而勾选面板管理的是 `selectedModels`；于是同时出现在**两个**列表里的模型根本无法选中，勾选也没有任何变化。现在勾选会把该模型从 `hiddenModels` 移除，两套列表不会再互相矛盾。
- **修复(池)：后续配额刷新列出该模型时，撤销"模型不受支持"的学习结果（合并 PR #191）。** `markModelUnsupported` 从 agy 的"model X is not recognized"学习而来，之后池会把它视为该账号的最终结论直到宿主重启。但 agy 在**模型列表加载失败**时也会这样回答（TLS handshake timeout），一次网络抖动就可能让某个模型在整段会话里被禁用。现在只要配额刷新里出现了该模型，就会清除这条拒绝记录。
- **修复(warmup)：识别并重试"配额窗口从未激活"的情况（合并 PR #190）。** Warmup 报告成功，但配额窗口一直是 100%、每次同步都把重置时间往后推——因为探测命中了 agy 的 `print timeout` 且 `num_turns: 0`（日志为 `MCP: 8 server(s) still connecting after 1m0s: dsh`）。现在探测会把这种结果判为激活失败并重试，而不是报成功。

## Unreleased

### English
- **Fix(ui): a paid account is no longer badged "Ultra" from a signal that cannot tell Pro from Ultra.** Every paid account's Gemini quota group lists `… Gemini 4 Argon …` in its description (agy 1.5.12+ enumerates members), all of them carry the argon models, and agy 1.5.15 no longer emits a separate Argon group at all — so the "Argon folded into the shared pool ⇒ Ultra" rule was true for Pro and Ultra alike and badged **six Pro accounts as Ultra** ("我大多数都是pro"). Verified on the reporting machine: `/usage` carries no tier field, no local file persists one, `loadCodeAssist` answers the Gemini Code Assist tier (`free-tier`, `allowedTiers=[free-tier*, standard-tier]`) which says nothing about Argon, and the Antigravity licence service (`google.gca.aicode.v1main.FetchLicensesResponse.userTier`, tier ids `G1_PRO_TIER` / `G1_ULTRA_TIER` / `gcp-ge-ultra-tier`) 404s on `cloudcode-pa` and `aicode.googleapis.com` without a project context. A paid account (5h window or a dedicated Argon bucket) is now reported as **Pro** — the common plan and the conservative answer; `isStalePlanTier('ultra')` always re-derives, so a stored Ultra decays instead of being guessed at. Showing Ultra again requires a real licence read or an explicit user-set tier, not quota data.
- **Feat(cli): `/agy plan <id|alias> <pro|ultra|free|enterprise|auto>` pins the badge on the one honest Ultra source — you.** The pin lives in `pool.json` (`planTierOverride`), outranks the inference in `resolveAccountPlanTier`, and survives the hourly quota refresh (which keeps writing the inferred `planTier` and never touches the pin). `auto` clears it. Needed because the badge can no longer prove Ultra: showing the conservative Pro for a real Ultra account is a smaller lie than the six-Ultra bug, but it is still a lie, and only the user knows which account is which.
- **Fix(ui): a turn that ends on "I am running X, I will report later" is no longer a dead end.** agy sometimes answers with a status line instead of a result — live `session-e778203d` (2026-11-23 16:46Z) ended on *"正在运行 Windows Vulkan RTX 2080 Ti 实机多场景截帧…，完成后立即审图与精修。"* while nothing was running inside agy (no live tool step, no background task, no timer) and `backgroundWakeup` is off by default, so no wake path existed: the turn closed as `completed` and the session sat silent for 16 hours until the user asked "好了吗". New `src/common/announcement.ts` recognises the shape (`isInProgressAnnouncement`, ≤320 chars, not a markdown report) and `BackgroundWakeWatcher.maybeNudgeAnnouncement()` spends ONE bounded follow-up turn (`agent.followup`, 6 s grace so `finish`/`turn/end` land) telling agy to execute what it announced. Guards: only after a turn that actually ran tools, never when a background task / schedule / ACP call is still live (that belongs to the wake path), one nudge per turn generation, three per session, cancelled by a new attempt or a human turn. Independent of `backgroundWakeup`: a promise is not a result at any setting. `backgroundWakeState.announcementNudges` reports the count.
- **Fix(critical): a per-model quota reading lands in the window it actually describes.** `fetchAvailableModels` returns `quotaInfo` with no window label; when `retrieveUserQuotaSummary` is refused (free tier, 403 PERMISSION_DENIED) there was nothing to match the reset against, so the WEEKLY number was filed into the 5-HOUR slot. The primary account's card rendered "5 小时额度 100% · 周额度 (empty) · 11/30 22:46" plus a Pro badge — four numbers describing buckets that account never had, frozen forever by `mergeFallbackFamilyQuota` (live 2026-11-23/24). New physical discriminator `looksLikeWeeklyWindow()` (`reset - now > 6h` ⇒ weekly, since a live 5-hour bucket always resets within five hours): `ingestModelCatalog` now writes such a reading to `weeklyFraction`/`weeklyResetTime` and leaves the 5-hour slot unknown, `undoWeeklyInFiveHourSlot()` migrates rows already persisted with the mis-filing, and `isStalePlanTier('pro', …, quotaUnavailable)` drops a stored Pro badge when the account is `no_summary_access` with no 5-hour evidence. A paid account refused transiently keeps its Pro badge (its 5h reading still proves the window).
- **Tests:** `test/announcement-nudge.test.ts` (8 — shape detector, fragment join, tool-activity gate, one nudge per turn with wakeups off, live background task skipped, failed/superseded skipped, three-per-session cap), `test/quota-weekly-window-filing.test.ts` (8 — 6h boundary, mis-filing migration, free-tier weekly-only rows, paid-plan windows untouched, Pro→Free and Pro-stays-Pro), and the plan-tier regression now pins "description enumerates Argon ⇒ still Pro" plus "a stored Ultra is always re-derived".

### 中文
- **修复(界面)：付费账号不再因为一条分不出 Pro/Ultra 的信号被标成 Ultra。** 所有付费账号的 Gemini 配额组 description 都枚举 `… Gemini 4 Argon …`（agy 1.5.12 起会把成员列出来），所有账号的模型目录都带 argon 模型，而 agy 1.5.15 已不再单独返回 Argon 组——于是「Argon 折叠进共享池 ⇒ Ultra」这条判据对 Pro 与 Ultra 同样成立，把 **6 个 Pro 账号全标成 Ultra**（用户原话「我大多数都是pro」）。本机实测：`/usage` 没有任何 tier 字段，本地也没有持久化档位；`loadCodeAssist` 返回的是 Gemini Code Assist 的档位（`free-tier`，`allowedTiers=[free-tier*, standard-tier]`），与能不能跑 Argon 无关；Antigravity 真正的许可证来源（`google.gca.aicode.v1main.FetchLicensesResponse.userTier`，档位 id 如 `G1_PRO_TIER` / `G1_ULTRA_TIER` / `gcp-ge-ultra-tier`）在 `cloudcode-pa` 与 `aicode.googleapis.com` 上都需 project 上下文、裸调用 404。现在付费账号（有 5h 窗口或独立 Argon 桶）一律呈现 **Pro**——既是常见套餐也是保守答案；`isStalePlanTier('ultra')` 恒为重算，持久化的 Ultra 会被纠正而不是被猜。要重新显示 Ultra，必须补一条真实许可证读取或用户手动指定档位，不能从配额数据猜。
- **特性(CLI)：`/agy plan <id|alias> <pro|ultra|free|enterprise|auto>` 手动钉住徽章——这是目前唯一诚实的 Ultra 来源。** pin 存在 `pool.json`（`planTierOverride`），在 `resolveAccountPlanTier` 里优先于推断，且**不受每小时配额刷新影响**（刷新只写推断出的 `planTier`，不碰 pin）。`auto` 清除。之所以需要它：徽章已经无法证明 Ultra——给真 Ultra 号显示 Pro 虽然是比「6 个号全 Ultra」更小的谎，但仍是谎，而哪个号是 Ultra 只有你知道。
- **修复(关键)：以「正在运行 X，完成后立即汇报」收尾的回合不再变成死胡同。** agy 有时把状态播报当最终答复——实测 `session-e778203d`（2026-11-23 16:46Z）以「正在运行 Windows Vulkan RTX 2080 Ti 实机多场景截帧…，完成后立即审图与精修。」收尾，而当时 agy 里没有任何东西在跑（无未完成工具步骤、无后台任务、无定时器），且 `backgroundWakeup` 默认关闭，于是所有唤醒路径都不成立：回合计为 `completed`，会话静默 16 小时，直到用户问「好了吗」。新增 `src/common/announcement.ts` 识别该形态（`isInProgressAnnouncement`，≤320 字符且不是 Markdown 报告），`BackgroundWakeWatcher.maybeNudgeAnnouncement()` 只花**一次**有界续接（`agent.followup`，6s 宽限让 `finish`/`turn/end` 先落盘）要求 agy 立刻执行它自己宣布的动作。约束：仅在该轮真的执行过工具后触发；有后台任务/schedule/ACP 调用仍在跑时交给既有唤醒路径；每轮次代最多 1 次、每会话最多 3 次；新回合或人工发言即取消。**不受 `backgroundWakeup` 控制**——承诺不是结果。状态里新增 `backgroundWakeState.announcementNudges` 计数。
- **修复(关键)：逐模型配额读数落进它真正描述的窗口。** `fetchAvailableModels` 的 `quotaInfo` 不带窗口标签；`retrieveUserQuotaSummary` 被拒时（免费档 403 PERMISSION_DENIED）没有任何桶可匹配 reset，于是**周读数被写进了 5 小时行**。主账号卡片因此显示「5 小时额度 100% · 周额度（空白）· 11/30 22:46」外加 Pro 徽章——四个数字描述的都是该账号根本没有的桶，还被 `mergeFallbackFamilyQuota` 永久冻住（实测 2026-11-23/24）。新增物理判据 `looksLikeWeeklyWindow()`（`reset - now > 6h` ⇒ 周窗口，因为活的 5 小时桶永远在 5 小时内重置）：`ingestModelCatalog` 遇到这种读数只写 `weeklyFraction`/`weeklyResetTime`，5 小时槽位保持「未知」；`undoWeeklyInFiveHourSlot()` 迁移已经按错法落盘的行；`isStalePlanTier('pro', …, quotaUnavailable)` 在 `no_summary_access` 且无 5h 证据时撤掉持久化的 Pro 徽章。瞬时被拒的付费账号仍保留 Pro（它的 5h 读数仍是证据）。
- **测试：** `test/announcement-nudge.test.ts`（8 条）、`test/quota-weekly-window-filing.test.ts`（8 条）；plan-tier 回归新增「description 枚举 Argon 仍是 Pro」与「stored Ultra 一律重算」。

## 0.6.76 (2026-11-24)

### English

- **Fix(mcp): drop empty-string enum members — this was failing EVERY turn since 0.6.73 (merges PR #189).** A tool schema declaring `enum: ["read", "write", "admin", ""]` made Gemini answer `400 INVALID_ARGUMENT … enum[3]: cannot be empty`, and one such tool fails the whole `GenerateContentRequest` even if it is never called. `sanitizeMcpSchema` only removed a completely empty `enum`, not empty members; it now filters `''` and `null` (including values merged from `anyOf`/`oneOf` `const` branches) and then applies the existing empty-enum cleanup. Rolling back to 0.6.61 was the only workaround.
- **Fix(translate): a re-translation replaces the reply's card instead of stacking (merges PR #186).** Every `plugin:agy-link/translation` record became its own chat node, so translating the same reply again with `force` left the old translation in place too. In `card` mode that is two stacked cards; in `replace` mode (#178) every stacked card is shown in place of the reply — one reported reply ended up showing six translations in a row. Records are now identified by the reply they belong to, so a re-translation replaces the previous one.
- **Fix(translate): retry a failed automatic translation (merges PR #187).** `autoTranslateTurn` made exactly one attempt per finished turn; a transient failure left the reply untranslated for ever. When Google answered `503 No capacity available` for hours, replies stayed in the original language until someone retried by hand. A failed automatic attempt is now retried within a bounded budget.

### 中文

- **修复(mcp)：去掉空字符串 enum 成员——自 0.6.73 起这会让**每个回合**都失败（合并 PR #189）。** 某工具 schema 声明 `enum: ["read", "write", "admin", ""]`，Gemini 便返回 `400 INVALID_ARGUMENT … enum[3]: cannot be empty`，而**只要有一个这样的工具，整个 `GenerateContentRequest` 就失败**（即使从不调用它）。`sanitizeMcpSchema` 此前只清理完全空的 `enum`，不清理空成员；现在会过滤 `''` 与 `null`（含从 `anyOf`/`oneOf` 的 `const` 分支合并来的值），再套用原有的空 enum 清理。此前只能回退到 0.6.61 规避。
- **修复(翻译)：重复翻译替换原卡片而不是堆叠（合并 PR #186）。** 每条 `plugin:agy-link/translation` 记录都会成为独立聊天节点，于是用 `force` 重新翻译同一回复时，旧译文仍留在原处。`card` 模式下是两个卡片叠着；`replace` 模式（#178）下更糟——每个堆叠的卡片都会顶替原回复，有用户的一条回复最终连续显示了六份译文。现在记录以"它翻译的那条回复"为标识，重复翻译会替换前一份。
- **修复(翻译)：自动翻译失败后重试（合并 PR #187）。** `autoTranslateTurn` 每个回合只尝试一次，瞬时失败后该回复就永久不翻译了。当 Google 连续数小时返回 `503 No capacity available` 时，回复会一直停留在原文，直到有人手动重试。现在失败的自动尝试会在有界预算内重试。

## 0.6.75 (2026-11-24)

### English

- **Fix(acp): a foreground turn is never evicted from the process pool (merges PR #184, fixes #182).** `AcpProcess.lastUsedAt` only moved on outbound JSON-RPC writes. During a single `session/prompt` that runs longer than `idleTtlMs` (default 15 minutes) the server only pushes `session/update`, so nothing re-stamped the process: the 60-second sweep read it as idle and closed it **mid-turn**, killing long multi-step workflows. The pool now refuses to evict a process with an in-flight prompt (and re-stamps it), the idle window restarts when the last prompt settles, and an actual eviction logs the pid plus how long it had been idle.

### 中文

- **修复(acp)：正在跑前台回合的进程不再被进程池回收（合并 PR #184，修复 #182）。** `AcpProcess.lastUsedAt` 只在出站 JSON-RPC 写入时更新。当单个 `session/prompt` 运行超过 `idleTtlMs`（默认 15 分钟）时，服务端只会持续推送 `session/update`，没有任何东西刷新该时间戳：于是每 60 秒一次的清扫把它判为空闲并**在回合中途关掉**，长链多步工作流因此被强行中断。现在进程池会拒绝回收仍有在飞 prompt 的进程（并重新打时间戳），最后一个 prompt 结束时会重置空闲窗口，真正发生回收时也会记录 pid 与已空闲时长。

## 0.6.74 (2026-11-24)

### English

- **Feat(credentials): external credential leases with bearer auth (merges PR #181, supersedes #173).** A process that launches the official `agy` itself — e.g. a long-running runner whose jobs must survive a DSH restart — can now borrow a pool account through the plugin's own selection, credential-slot and failure-settlement code, instead of fighting it for the machine-wide slot.
  - **Four routes** (`POST /lease/acquire|renew|release`, `GET /lease`) plus a discovery file `<pool dir>/.link-endpoint.json`.
  - **An isolated account on agy ≥ 1.5 is leased without the slot**: the lease prepares that account's token file and returns the exact `env` the caller sets on `agy`. The primary account (and isolated accounts on older agy) holds the slot for the lease's lifetime, like any in-plugin run.
  - **Auth (the point that blocked #173):** a 256-bit token is generated per plugin start and published **only** in the discovery file, which is written atomically with mode `0600`; on POSIX the owner and mode are verified after the write and the file is deleted if either is wrong. Every `/lease*` request must send `Authorization: Bearer <token>`, checked with `timingSafeEqual` **before** the cross-origin and method gates. No discovery file, no token, no lease.
  - **Bounded leases:** TTL defaults to 2 minutes (min 15s, max 10min) and a sweeper reclaims expired leases every 5 seconds, so a crashed external process cannot pin an account for ever.

### 中文

- **特性(凭证)：带 bearer 鉴权的外部凭证租约（合并 PR #181，取代 #173）。** 自己启动官方 `agy` 的进程——例如长任务必须跨 DSH 重启存活的 runner——现在可以通过插件自己的选号、凭证槽与失败结算逻辑**借用**池账号，而不是去抢那个机器级槽位。
  - **四条路由**（`POST /lease/acquire|renew|release`、`GET /lease`）加一个发现文件 `<pool dir>/.link-endpoint.json`。
  - **agy ≥ 1.5 上的隔离账号租约不占槽位**：租约只准备该账号的 token 文件，并返回调用方设置到 `agy` 上的确切 `env`。主账号（以及旧版 agy 的隔离账号）则在租约期间持有槽位，与在插件内运行完全一致。
  - **鉴权（正是当初拦下 #173 的那一条）**：每次插件启动生成 256-bit 随机 token，**只**公布在发现文件里；该文件原子写入且权限 `0600`，POSIX 下还会在写入后校验 owner 与 mode，任一不符即删除文件。所有 `/lease*` 请求必须携带 `Authorization: Bearer <token>`，用 `timingSafeEqual` 校验，且**先于**跨源与方法门禁。没有发现文件就没有 token，也就没有租约。
  - **租约有界**：TTL 默认 2 分钟（最小 15 秒、最大 10 分钟），并有每 5 秒运行的清扫器回收过期租约——外部进程崩溃也不会永久占住账号。

## 0.6.73 (2026-11-24)

### English
- **Fix(critical): a third-party MCP schema no longer fails EVERY turn.** `agy` declares the MCP servers it opens itself (godot, blender, computer-use, chrome-devtools) to Google verbatim, so ONE tool whose schema says `"type":"array"` without `items` makes the whole `GenerateContentRequest` fail with `400 INVALID_ARGUMENT … properties[vertices].items: missing field` — even when that tool is never called. `godot-mcp` 3.1.0 ships 12 such tools, which is why six consecutive turns on the reporting machine could never complete. The fix adds a **schema doctor**: `writeMcpConfig()` routes every foreign stdio entry through `dist/mcp-sanitize.mjs`, a transparent stdio JSON-RPC proxy that repairs `tools/list` with the same `sanitizeMcpSchema` + `enforceArrayItems` the reverse bridge already uses and forwards every other frame untouched; the original spec travels in `DSH_AGY_MCP_TARGET`, so teardown (or another host rewriting the registry) can always unwrap. `agy`'s stale per-tool descriptors under `<home>/.gemini/antigravity-cli/mcp/<server>/` — which still carry the broken schema — are dropped on rewrite. Verified live: all 217 tools from the four wrapped servers now declare zero item-less arrays.
- **Fix(critical): the idle sweep no longer kills a live turn at the 15-minute mark.** `lastUsedAt` only moved on OUTBOUND RPCs, but a mirrored-tool turn sends exactly one `session/prompt` and then streams updates for however long the agent works — so `evictIdle()` read a healthy 15-minute turn as idle and closed the process tree (`agy acp exited (code=1, signal=null)`). `AcpProcess.isBusy` (any `session/prompt` still pending) now exempts a process from both the idle sweep and capacity eviction, every inbound frame refreshes `lastUsedAt`, and a pool that is full of busy processes oversubscribes by one instead of killing someone's work.
- **Fix(critical): a retry of a process-killed turn spawns a new process instead of replaying the corpse.** A recording that settled with `PROCESS_EXIT` / `TIMEOUT` / `INVALID_OUTPUT` cannot be resumed, yet the adapter re-drove it, so all five retries failed in 8/10/8/8/193 ms and the user saw `本轮运行失败` with the retry counter exhausted. `isRevivableFailure()` now makes the adapter forget the dead recording and assemble a fresh attempt; account-scoped failures keep their `claimFailover` rotation path.
- **Fix(selection): a live conversation never hops accounts mid-thread.** `selectSessionAccount()` short-circuited to `pool.selectAccount()` on Windows (`parallelSameAccount`, the shared-credential-slot rule) BEFORE the session's own binding was consulted, so any other session or background run that marked a different account active silently moved the user's NEXT turn onto that account — and on Windows that swaps the global credential slot, changing which quota the turn spends. Session affinity now runs first on every platform; the pack-share rule still decides for sessions with no usable binding (fresh sessions keep converging on one slot). Regression: `test/host-branches.test.ts` (bound session beats the pool pointer on win32) plus the long-red `test/adapter.test.ts` sticky-account case, now green.
- **Fix(ui): the conversation header badge reports THIS session's model family, not the Gemini pointer.** Account selection is per family: an `Gemini 4 Argon` turn runs on the Argon-eligible account even when the `google` pointer names another one, and Argon bills its own weekly book. The badge resolved `pool.resolvedActiveAccountIds.google` unconditionally, so an Argon session announced a different account *and* that account's Gemini 5-hour percentage — contradicting the model in the composer and the console's Argon row ("菜单里显示的 Argon 不是这个账号"). A new `GET /plugins/agy-link/session-view?session=<id>` resolves the model actually selected for the conversation (`model/selection` event → `defaultModel` → last run), maps it to its family, then picks the account in the scheduler's own order — the session's sticky binding, the per-family pin, the side-effect-free eligibility prediction — and reads the percentage from THAT family's quota book. Measured on the reporting machine: the session showed `AGY · dao 98%` (dao's Gemini 5h) while it was draining account **ele**'s Argon pool (100% → 34% during the session); the badge now reads `AGY · ele` with ele's Argon weekly.
- **Fix(ui): the badge claims nothing before it knows the family.** A conversation whose view has not answered yet shows the account count only — no alias, no percentage — instead of borrowing another family's pointer. The session-less preview (settings, older hosts) keeps the historical google readout, so nothing else regressed. `sessionStickyAccount` is now exported from account selection so the readout reuses the exact predicate the scheduler uses instead of a second copy.
- **Fix(ui): a quota window whose reset boundary already passed is marked stale** (muted percentage + "window reset · data is old") rather than printed as a live number, and Argon never borrows a 5-hour slot it does not have.
- **Fix(ui): one alias rule instead of three.** The console card, the enable/disable toast and the header badge each detected a "generated default" alias by comparing the stored string with the old Chinese literal `主账号 (系统登录)`; a row written in any other language therefore showed its raw stored label on one surface and the localized default on another. `accountDisplayAlias()` now decides in one place (flag first, then "primary slot created before the flag existed") and all three call it. Tests: `test/account-alias.test.ts`.
- **Contract/docs:** `StatusPayload.lastRun`'s client type now matches what the host sends (`processOk`/`processCode`) instead of the phantom `ok`/`code`; `lastActiveAccountId` no longer documents itself as "the single source of truth for the in-use badge"; the duplicated doc block on `markAccountActive` is gone; the router comment no longer names a fixed route count.
- **Docs:** `docs/KNOWN-GAPS.md` records the third-party MCP failure mode — `~/.gemini/config/mcp_config.json` servers are loaded by agy itself and their raw schemas go to Gemini, so one array without `items` fails the whole turn (`...properties[args].items: missing field`). godot-mcp declares 12 of them; the plugin's reverse bridge hardens DSH-side schemas (0 violations on the same tools) but cannot reach a server agy opens on its own.
- **Fix(test): the neutral aux workspace assert is separator-agnostic.** `test/call-context.test.ts` compared `workspaceRoot.endsWith('/agy-link/aux-cwd')`, which can never hold on Windows (`…\agy-link\aux-cwd`) even though `auxWorkspaceDir()` builds the path with `path.join` correctly. The assert now normalises separators, so the Windows-only red is gone without weakening the intent.
- **Tests:** `test/mcp-sanitize-doctor.test.ts` (8 — the real godot shapes, end-to-end shim handshake, registry wrap/restore, stale-shim re-pointing, cache invalidation, missing-shim fallback), `test/acp-busy-idle-guard.test.ts` (3 — busy lifecycle, inbound-frame activity, idle/capacity exemption), and a `PROCESS_EXIT` revival case in `test/idle-grace-empty-result-and-dead-continuation.test.ts`.
- **Tests:** `test/session-view.test.ts` (9 — family resolution, sticky vs pin, prediction vs "in use", stale window, empty selection, unsupported family), `test/session-badge.test.ts` (4 — view wins, unanswered session claims nothing, legacy preview, rendered badge), `test/account-alias.test.ts` (4 — one alias rule), and `/session-view` added to the frozen HTTP surface with a behavior test (session model outranks `defaultModel`).

### 中文
- **修复(关键)：第三方 MCP 的 schema 不再让整轮请求失败。** `agy` 会把自己加载的 MCP 服务器（godot、blender、computer-use、chrome-devtools）的 schema 原样声明给 Google：只要有一个工具写成 `"type":"array"` 却没有 `items`，整个 `GenerateContentRequest` 就会 `400 INVALID_ARGUMENT … properties[vertices].items: missing field`——哪怕那个工具根本没被调用。`godot-mcp` 3.1.0 一次就声明了 12 个这种工具，这正是现场连续六轮都无法完成的根因。本次加入**schema 医生**：`writeMcpConfig()` 把所有外部 stdio 条目改为经 `dist/mcp-sanitize.mjs` 启动（透明 stdio JSON-RPC 代理，仅用反向网桥同一套 `sanitizeMcpSchema` + `enforceArrayItems` 修 `tools/list`，其余字节原样转发），原始 spec 存在 `DSH_AGY_MCP_TARGET` 里，所以卸载/另一宿主改写注册表时总能还原；同时清掉 agy 在 `<home>/.gemini/antigravity-cli/mcp/<server>/` 下的旧工具描述缓存（它们还带着坏 schema）。实测：四个被包裹的服务器共 217 个工具，缺 `items` 的数组为 0。
- **修复(关键)：空闲清扫不再在 15 分钟处杀掉正在跑的轮次。** 旧实现只在**发出** RPC 时更新 `lastUsedAt`，而镜像工具模式下整轮只发一次 `session/prompt`，之后全是流式更新，于是 `evictIdle()` 把一个健康跑了 15 分钟的轮次当成空闲，`closeGracefully` → `killTree` 直接杀掉（`agy acp exited (code=1, signal=null)`）。现在 `AcpProcess.isBusy`（任一 `session/prompt` 仍在 pending）同时豁免空闲驱逐与容量淘汰，任何入站帧都刷新 `lastUsedAt`，池里全是活轮次时宁可控额超配一个新进程也不杀别人的工作。
- **修复(关键)：进程级死亡的轮次，重试要新起进程而不是重放尸体。** 以 `PROCESS_EXIT` / `TIMEOUT` / `INVALID_OUTPUT` 收尾的 recording 无法续接，但适配器仍去重驱它，于是 5 次重试分别耗时 8/10/8/8/193ms 全部失败，界面只剩「本轮运行失败」+ 重试计数耗尽。`isRevivableFailure()` 现在让适配器遗忘死 recording 并重新组装一次尝试；账号级错误仍走 `claimFailover` 换号路径。
- **修复(选号)：对话中途不再悄悄换号。** `selectSessionAccount()` 在 Windows 上先执行了 `pool.selectAccount()`（`parallelSameAccount`，共用凭据槽规则），**之后**才看会话自己的绑定；于是别的会话或后台任务一旦把另一个账号标成活跃，用户下一回合就被搬到那个账号上——在 Windows 上这还会切换全局凭据槽，连「这一轮花的是谁的额度」都变了。现在会话绑定在所有平台都优先；打包规则只决定**没有可用绑定**的新会话（新会话依旧收敛到同一个槽）。回归：`test/host-branches.test.ts`（win32 下绑定压过池指针）+ 长期失败的 `test/adapter.test.ts` 粘账户用例，现已通过。
- **修复(界面)：会话头徽标改为报告「本会话模型所属家族」的账号，而不是 Gemini 指针。** 选号是按模型族独立进行的：`Gemini 4 Argon` 的回合会落在有 Argon 权限的账号上，即使 `google` 指针指着另一个账号，而且 Argon 消耗它自己的周额度。徽标此前无条件读 `pool.resolvedActiveAccountIds.google`，于是 Argon 会话既报了错误的账号、又报了那个账号的 Gemini 5 小时百分比，与输入框里的模型和控台的 Argon 行同时矛盾（即「菜单里显示的 Argon 不是这个账号」）。新增 `GET /plugins/agy-link/session-view?session=<id>`：先解析该会话真实选中的模型（`model/selection` 事件 → `defaultModel` → 上次运行），映射到家族，再按调度器同一顺序取号（会话粘性绑定 → 该家族显式 pin → 无副作用的资格预测），百分比取自**该家族自己的配额账**。在现场机器上实测：会话显示的是 `AGY · dao 98%`（dao 的 Gemini 5h），而它实际一直在消耗 **ele** 的 Argon 池（会话期间 100% → 34%）；现在徽标显示 `AGY · ele` 并附 ele 的 Argon 周额度。
- **修复(界面)：在弄清家族之前，徽标什么都不声明。** 会话视图尚未返回时只显示账号数量，不借别的家族的指针来充数。没有会话上下文的预览（设置面板、旧宿主）仍走原来的 google 读数，其余行为不变。`stickyAccount` 已从选号模块导出为 `sessionStickyAccount` 供只读视图复用，避免再出现第二份「谁在用」的判定。
- **修复(界面)：重置边界已过的窗口标记为陈旧**（百分比转灰 +「窗口已重置 · 数据偏旧」），不再当作实时数字展示；Argon 也绝不会去借它并不存在的 5 小时窗口。
- **修复(界面)：账号别名只保留一套规则。** 控台卡片、启用/停用提示条与会话徽标各自用「与旧中文串 `主账号 (系统登录)` 相等」来判断「这是自动生成的默认别名」，于是用任何其他语言写入的账号会在一块界面上显示原始字符串、在另一块界面显示本地化默认名。现在由 `accountDisplayAlias()` 统一判定（先看标记，再看「标记出现之前创建的机器级主账号」），三处共用。测试：`test/account-alias.test.ts`。
- **契约/文档：** 客户端 `StatusPayload.lastRun` 的类型改成宿主真实下发的 `processOk`/`processCode`（原来写的是并不存在的 `ok`/`code`）；`lastActiveAccountId` 的注释不再自称「in-use 徽标的唯一事实源」；`markAccountActive` 上方重复的文档块已删；路由注释不再写死路由条数。
- **文档：** `docs/KNOWN-GAPS.md` 记录第三方 MCP 的失效模式——`~/.gemini/config/mcp_config.json` 里的服务器由 agy 自己加载、原始 schema 直接送给 Gemini，只要有一个数组缺 `items`，整个回合就被拒（`...properties[args].items: missing field`）。godot-mcp 声明了 12 处；本插件的反向网桥会硬化 DSH 侧 schema（同一批工具 0 违规），但碰不到 agy 自行拉起的服务器。
- **修复(测试)：中性 aux 工作目录的断言改为分隔符无关。** `test/call-context.test.ts` 用 `workspaceRoot.endsWith('/agy-link/aux-cwd')` 断言，而 Windows 的真实路径是 `…\agy-link\aux-cwd`——`auxWorkspaceDir()` 本身用的是 `path.join`，实现是对的。断言改为先归一化分隔符，既不放松语义，也消掉了这条 Windows-only 红。
- **测试：** `test/mcp-sanitize-doctor.test.ts`（8 条：真实 godot schema 形态、代理端到端握手、注册表包裹/还原、旧 shim 重指向、缓存失效、缺 shim 兜底）、`test/acp-busy-idle-guard.test.ts`（3 条：busy 生命周期、入站帧算活动、空闲/容量豁免），以及 `test/idle-grace-empty-result-and-dead-continuation.test.ts` 新增的 `PROCESS_EXIT` 复活用例。
- **测试：** 新增 `test/session-view.test.ts`（9 条：家族解析、粘性 vs pin、预测 vs「当前使用」、陈旧窗口、空选择、无可用家族）、`test/session-badge.test.ts`（4 条：视图优先、未返回时不声明、旧预览、实际渲染）、`test/account-alias.test.ts`（4 条：统一别名规则），并把 `/session-view` 纳入冻结的 HTTP 路由面与行为测试（会话模型优先于 `defaultModel`）。

## 0.6.72 (2026-11-23)

### English

- **Fix(client): a translate button that mounted while a translation was already in flight no longer spins forever (merges PR #180, fixes #179).** `TranslateAction` asked `GET /translate/state` exactly once on mount. A `busy` answer raised the spinner, and nothing asked again — only this page's own `POST /translate` settled `working`, and an auto-translation running in the session has none. The spinner then outlived the card until the panel remounted (switching conversations was the usual workaround).
  - The mount effect is now a small probe loop: `busy` keeps the spinner and re-asks in 3 s, `ready` settles to ✓, and an `idle` that follows a `busy` releases the spinner this probe raised (the run failed or was cancelled). An `idle` on the first probe still changes nothing, as before — so a reply that was never translating does not flash.

### 中文

- **修复(客户端)：若翻译按钮在「已有翻译正在进行」时挂载，不再永久转圈（合并 PR #180，修复 #179）。** `TranslateAction` 挂载时只查一次 `GET /translate/state`。返回 `busy` 会升起 spinner，但之后没有任何人再问——只有本页自己发起的 `POST /translate` 才会把状态落定，而会话里正在跑的自动翻译没有这一环。于是 spinner 一直活到面板重新挂载（用户通常靠切换会话再切回来绕过）。
  - 现在挂载 effect 变成一个小探测循环：`busy` 保持 spinner 并每 3 秒重问一次；`ready` 落定为 ✓；若 `busy` 之后变成 `idle`（该轮失败或被取消），则释放本次探测升起的 spinner。首次探测就是 `idle` 时行为不变——从没翻译过的回复不会闪一下。

## 0.6.71 (2026-11-23)

### English

- **The "Image quota" row is gone.** `agy -p /usage` (both the plain text and the `--output-format json` `command.data.groups[]`) only reports GROUP-level buckets — verified on a Pro account (Gemini / Claude&GPT / Gemini 4 Argon) and on a free one: neither output mentions `image`/`imagen` anywhere, and `agy models` does not even list `gemini-3.1-flash-image`. Per-model image buckets only exist in Google's internal REST fallback, so the panel no longer renders them: a value that can only appear when the CLI already failed is not a stable metric, and re-fetching it on every refresh would add Node TLS traffic to an internal endpoint for zero scheduling value. Single-model pause rows (local cooldowns) are kept.
- **A frozen 5-hour row no longer proves a paid plan.** The "quota refresh failed" note used to describe any account with a stale `remainingFraction` as a refused PAID account; a lapsed Pro account kept its frozen 100% bar and got that wording while its own CLI reported weekly-only. The paid wording now requires the 5-hour reading to be NEWER than the refusal stamp.
- **Feat(translate): a `replace` display mode, so the translation can stand in for the reply instead of repeating it (merges PR #178).** New setting `translateDisplay` (Settings → 「译文显示方式」, next to the translate-button switch):
  - `card` (**default**) — unchanged: the Gemini card sits under the reply.
  - `replace` — the translated text takes the reply's place, with a small footer (`✦ Gemini translation · Show original · Copy`) to flip back.
  - It is **display only**: the session, and therefore the model's own context, keeps the original text. The hiding is one declarative `:has()` stylesheet rule keyed on the card's own `data-display`/`data-show-original`; nothing in the DOM or the session is rewritten. If DSH ever seats an intermediate node the rule simply stops matching and both texts show — the failure direction is "shows too much", never "hides the reply for good".
  - Four locales carry the copy; config validation, `/status`, HTTP contract and DOM tests updated.

### 中文

- **去掉「图片额度」行。** 实测 `agy -p /usage`（文本与 `--output-format json` 的 `command.data.groups[]`）在 Pro 账号（Gemini / Claude&GPT / Gemini 4 Argon 三组）与免费账号上都只有**分组级桶**，整份输出 `image`/`imagen` 零命中；`agy models` 连 `gemini-3.1-flash-image` 都不列。逐模型图片桶只存在于 Google 内部 REST 的降级路径，因此控制台不再渲染：一个「只有 CLI 失败时才可能出现」的数值不是稳定指标，而为了它每轮去打内部端点只会凭空增加 Node TLS 指纹暴露、对调度毫无价值。「单模型暂停」行（本地冷却）保留。
- **冻结的 5 小时行不再当作付费证据。** 原来只要有 `remainingFraction` 就把账号描述成「付费账号被汇总接口拒绝」；订阅失效的账号会留着冻结的 100% 5h 行，于是文案与实际（CLI 只报周额度）自相矛盾。现在要求 5 小时读数**比拒绝时间更新**才使用付费措辞。
- **特性(翻译)：新增 `replace` 显示模式，让译文直接替代原回复而不是重复一遍（合并 PR #178）。** 新设置 `translateDisplay`（设置 → 「译文显示方式」，紧邻翻译按钮开关）：
  - `card`（**默认**）—— 行为不变：Gemini 卡片显示在回复下方。
  - `replace` —— 译文占据回复的位置，底部保留一条小栏（`✦ Gemini 翻译 · 显示原文 · 复制`）可翻回原文。
  - **仅影响显示**：会话与模型上下文仍保留原文。隐藏逻辑是一条声明式 `:has()` 样式规则，依据卡片自身的 `data-display` / `data-show-original`；DOM 与会话都不被改写。若 DSH 将来在中间插入节点，规则会**自然失效并同时显示两份**——失败方向是"多显示"，绝不是"回复被永久隐藏"。
  - 四语言文案齐全；配置校验、`/status`、HTTP 契约与 DOM 测试均已更新。

## 0.6.70 (2026-11-23)

### English

- **Fix(client): translation and ACP cards register once `uiConversation` exists, instead of racing boot.** The client boot entry only waits for `slots` and `locale`, so the host can apply this plugin before `dsh-client-ui-conversation` has provided its service. `installTranslationUi` / `installAcpCards` looked the service up once; when it was not there yet they registered nothing and logged nothing, so every `plugin:agy-link/translation` record stayed in the session while no card was ever rendered (seen on DSH desktop 0.2.2-rc.3: the conversation event registry held 34 Definitions and none was `agy-translation`, although the records had reached the renderer). Both now register through `ctx.inject(['uiConversation'], …)` — the host's own pattern — and re-register if the service is provided again; a composition without `inject` keeps the immediate lookup. Already-persisted records render as soon as the fixed client loads; nothing in the session log changes.

- **Fix(auth): the 需重新登录 badge now means what it says, and stops crying wolf.** Three unrelated states shared one red badge: a dead OAuth grant, a Google verification/TOS block, and "the plugin could not *prove* which account this process was". The third is transient (a flaky proxy makes agy's own `userinfo` lookup fail with `EOF`, so `applyAuthResult: email=` is empty) yet it quarantined a healthy login for up to ~70 minutes — the hourly poll is the only re-check, and flagged accounts are skipped by `shouldPollAccount()` in the meantime. Now: (1) `accountAuthState()` splits the badge into `relogin` / `validation` / `tos` (red) and `review` (**amber** "Verifying sign-in", tooltip says no re-login needed); (2) the ACP identity gate returns `unproven` for a keyring fallback whose userinfo lookup failed on the network and settles it as a **retryable NETWORK** failure — no strike, no flag — while a log that names a *different* account still quarantines (`classifyIdentity()` replaces `identityMismatch()`); (3) `healAuthFlagsFromQuota()` drops any flag older than a quota snapshot (whoever wrote it — web and CLI share `pool.json`), so "the card shows fresh percentages but still demands a sign-in" cannot happen; (4) `reverifyFlaggedAccounts()` runs on a 2-minute timer with a 2→4→8→16→30 min back-off, so a false positive clears on the first attempt while a genuinely dead login backs off. Spec: `.spec/credential-lifecycle.md` §4/§4.1. Tests: `test/acp-identity.test.ts`, `test/auth-flag-heal.test.ts`, `test/auth-flag.test.ts`.
- **Fix(acp): the context ring no longer reads 100% after a long tool-heavy turn (root cause of #158's remaining half).** `agy acp`'s `session/prompt` response reports usage **cumulative for the whole ACP session** — a 2-call session returns exactly `42216+14424 / 0+42217 / 760+7247`. DSH's context meter treats the last reported usage as current occupancy (`input + cacheRead + cacheWrite`), so forwarding that envelope produced a 4.45M prompt side on a 1,048,576 window. The authoritative per-call figure lives in `transcript.jsonl`, but `extractUsageFromRecord` only looked at nested `usage` / `token_usage` / `metadata.usage`; agy 1.5.x writes `input_tokens` / `cache_read_tokens` / `output_tokens` at the **top level**, so the tailer always returned zero samples and the plugin fell back to the cumulative envelope. The parser now accepts the top-level shape, and the post-prompt flush retries a bounded 4×40 ms so the last call is not lost to async disk writes.
- **Perf(aux): session-title / compaction / translation run in a neutral, cacheable directory.** These pure-text calls were spawned in the session workspace, so agy loaded the project's GEMINI.md/AGENTS.md on every one-shot process: ~12–20k uncached tokens at 0% cache each. They now run in `<state>/agy-link/aux-cwd` with no `--add-dir` (config `auxNeutralWorkspace`, default true; an explicit `workspaceRoot` wins). A stable empty prefix also makes later aux calls cache-hittable.
- **Perf(acp): one atomic model switch when the server advertises an effort-suffixed id.** When `models.availableModels` contains `gemini-4-hydrogen-xhigh`, one `session/set_model` replaces the `model → thought_level` double switch; any failure falls back to the two-step path.
- **Observability: every ACP turn logs `[cache] hit=..% ctx=.. in=.. cr=.. cw=.. out=.. reason=<...>`, and the counters are aggregated per local day.** `GET /plugins/agy-link/status` now carries `cacheStats` (today / up to 14 days / last turn / per-session last), `/agy cache-stats` (`/agy cache`) prints the daily report, and `/agy status` adds a one-line today summary. In-memory only — a health read-out, not a billing ledger. The reason taxonomy (`new-session` / `resume` / `rebuild` / `account-switch` / `model-switch` / `idle` / `retry` / `aux`) is a pure, tested function, so the next optimisation can be measured instead of guessed.
- **Fix(quota): a model-scoped 429 no longer cools the whole model family ("has quota left yet was benched" root cause).** Live account `ele` (Google family at 20%) was frozen from `google` for 4h32m by an **image-model** 429 — `You have exhausted your capacity on this model … reset after 4h32m32s`. The text matched `looksLikeHardRateLimit`, and `generate_image` was treated as family quota, so every Gemini text model lost rotation despite having quota. `isModelScopedQuotaFailure()` now recognises the three model-scoped shapes (`on this model`, model id containing `image`, `generate_image`): rotate this turn only, never write a family cooldown; `LiveQuotaFailoverState.modelScoped` stops `finalize` from adding one; `dropModelScopedCooldowns()` clears legacy model-scoped cooldowns at pool init.
- **Fix(quota): a single-account "sync" drops from ~19s to ~1–2s.** Measured `agy -p /usage` spending ~13s in `loadCodeAssist` then hitting the shutdown timeout, so the 20s budget expired before REST (which needed ~1s) produced the numbers. Each account now enters a 10-minute negative cache after a CLI `/usage` timeout (`CLI_USAGE_TIMEOUT_RETRY_MS`) and goes straight to REST; the hourly sweep also stops paying 20s per account.
- **Tests:** new `test/model-scoped-quota.test.ts`; `test/quota-failover-alignment.test.ts` case 5 rewritten for the new semantics (image-subagent 429 → rotate but **no** account cooldown). Spec: new [`.spec/cache-and-usage.md`](.spec/cache-and-usage.md) plus a model-scoped/CLI-negative-cache section in `.spec/quota-and-risk-control.md`.

- **Fix(ui): the subagent header pill now follows DSH's background-task behaviour — live only.** It previously rendered a permanent `0/45` pill and a panel whose only content was "已结束 45" (agy keeps finished subagent descriptors forever and never flips them off ALIVE). The control now returns nothing when no subagent is running, lists only running rows, shows `● N` instead of `running/total`, and the finished-history section plus its expand toggle/locales are gone.
- **Fix/quota: image generation now has its own scheduling dimension (model-scoped), instead of cooling or switching the whole Gemini family.** Google meters image generation against a per-model bucket inside the same `google` family (`quotas.google.models[].modelId = gemini-3.1-flash-image`), so a family-level 429 was the wrong granularity: a drained image bucket paused text models that still had quota, and the account switch interrupted any concurrent chat turn. Added persisted `modelCooldowns` per account+model, `isModelQuotaClear()` for the second dimension, `selectAccount(..., quotaModel)` plus a non-mutating `findAccount()` used by `ImageService` (so the sticky pointer never moves), and `recordModelFailure/recordModelSuccess` wired through the image failover hook. A `generate_image` 429 now pauses only the image model on that account, the parent turn keeps running, and the quota card shows `Model paused: gemini-3.1-flash-image → HH:MM`.
- **Fix(acp): an isolated account can no longer silently run as the machine-wide keyring account.** Root cause of session `8bade603`'s abrupt stop: after 15.6 min the ACP prompt returned an empty turn, the plugin discarded the process (`ForceStopCascadeTree` + `got signal terminated`) and fell back to CLI, whose six retries all exited 1 with empty stderr. The ACP process for isolated account `dao` had logged `ChainedAuth: authenticated via keyring` with `applyAuthResult: email=` (empty) — a stale isolated token fell back to the machine-wide keyring, the old gate treated "no email" as "unknown" and let it run as the primary account until that session died. Now: (1) isolated accounts refresh their own token (`ensureFreshToken`) before every ACP/CLI spawn; (2) `readAuthEvidenceFromLog` detects keyring fallback, and `identityMismatch` refuses it on an isolated HOME only when no email proves the expected identity (macOS legitimately labels a pre-seeded slot "keyring"); (3) `classifyExitOrFallback` keeps `rawErrText`, so the UI shows `ACP prompt returned an empty turn: ...` instead of a bare code 1. (4) An AUTH/identity failure now settles with an actionable error instead of falling back to CLI — the CLI would use the same bad credential and burn six retries.

- **修复/配额：生图改为独立的「模型级」调度维度，不再冷却或切换整个 Gemini 族。** Google 本来就按 **per-model** 计量，图片模型（`gemini-3.1-flash-image`）只是 `google` 族里的一个独立桶（`quotas.google.models[]`）。此前用族级 429 处理，导致「图片桶打空 → 还有额度的文本模型一起被暂停」，换号还会打断并行的聊天回合。现在：新增持久化的 `modelCooldowns`（账号 × 模型）、`isModelQuotaClear()` 第二维度、`selectAccount(..., quotaModel)` 与**不移动 sticky 指针**的 `findAccount()`（供 `ImageService` 局部轮换）、以及 `recordModelFailure/recordModelSuccess` 接入图片 failover。`generate_image` 的 429 只暂停该账号的图片模型，父回合继续跑，配额卡片新增 `单模型暂停: gemini-3.1-flash-image → HH:MM`。

- **修复(ui)：子代理表头改为与 DSH 后台任务一致，只展示"活的"。** 之前会常驻一个 `0/45` 胶囊，面板里只有「已结束 45」——agy 的子代理描述符会长期保留且状态永远停在 ALIVE。现在没有运行中的子代理时整个控件返回 `null`，面板只列运行中的行，计数改为 `● N`，并移除「已结束 / 展开已结束」及其文案。

### 中文

- **修复(客户端)：翻译卡片与 ACP 卡片改为等 `uiConversation` 就绪后注册，不再和启动顺序赛跑。** 客户端 boot 条目只等 `slots` 和 `locale`，宿主可能在 `dsh-client-ui-conversation` 提供服务之前就应用本插件。`installTranslationUi` / `installAcpCards` 只查一次服务，没查到就什么也不注册、也不留日志：`plugin:agy-link/translation` 记录照常写进会话，但一张卡片都不显示（DSH 桌面版 0.2.2-rc.3 实测：会话事件注册表里有 34 个 Definition，没有 `agy-translation`，而记录本身已经到了渲染进程）。现在两者都通过 `ctx.inject(['uiConversation'], …)`（宿主自己的写法）注册，服务重新提供时会重新注册；没有 `inject` 的环境仍走即时查找。修复后的客户端一加载，已落库的翻译就会显示，会话日志不做任何改动。

- **修复(鉴权)：红色的「需重新登录」现在名副其实，也不再狼来了。** 三种互不相干的状态共用一个红标：凭据真的失效、Google 验证/TOS 限制、以及「插件无法**证明**这个进程是哪个账号」。第三种是瞬时的（代理抖动会让 agy 自己的 `userinfo` 请求 EOF，于是 `applyAuthResult: email=` 为空），却能把健康登录隔离最长 ~70 分钟——后台轮询一小时才跑一次，而这期间 `shouldPollAccount()` 直接跳过被标记账号。现在：(1) `accountAuthState()` 把徽章拆成 `relogin` / `validation` / `tos`（红）与 `review`（**黄**「认证复核中」，tooltip 明确无需重新登录）；(2) ACP 身份门对「keyring 回落 + userinfo 网络失败」返回 `unproven`，按**可重试的 NETWORK** 处理——不记 strike、不落红标；只有日志点名**另一个**账号才隔离（`classifyIdentity()` 取代 `identityMismatch()`）；(3) `healAuthFlagsFromQuota()` 用「晚于标记的配额快照」证伪标记（无论写入者是本进程还是共用 `pool.json` 的另一个进程），杜绝「配额条是新的、徽章还要你登录」；(4) `reverifyFlaggedAccounts()` 由 2 分钟定时器驱动，并按 2→4→8→16→30 分钟退避：误报一轮即清，真死号不会被每两分钟敲 Google。规格：`.spec/credential-lifecycle.md` §4/§4.1；测试：`test/acp-identity.test.ts`、`test/auth-flag-heal.test.ts`、`test/auth-flag.test.ts`。
- **修复(acp)：隔离账号不再静默地以机器级 keyring 账号运行。** 会话 `8bade603` 突然中断的根因：跑满 15.6 分钟后 ACP 回合返回空结果，插件丢弃进程（日志 `ForceStopCascadeTree` + `got signal terminated`）并回退 CLI，CLI 六次重试全部 `agy exited with code 1`、stderr 为空。该回合的 ACP 进程是隔离账号 `dao`，但 agy 日志是 `ChainedAuth: authenticated via keyring` + `applyAuthResult: email=`（空）——隔离 token 失效后回落机器级 keyring，旧身份门把「无 email」当作「无法判断」放行，于是用主账号凭据一直跑到该会话失效。现在：(1) 隔离账号在每次 ACP/CLI spawn 前用 `ensureFreshToken` 刷新自己的 token；(2) `readAuthEvidenceFromLog` 识别 keyring 回落，`identityMismatch` 仅在**无法用 email 证明身份**时拒绝（macOS 上预置槽位后 agy 仍标 keyring，属正常）；(3) `classifyExitOrFallback` 保留 `rawErrText`，界面会显示 `ACP prompt returned an empty turn: ...` 而不是只剩 code 1。(4) AUTH/身份类失败不再回退 CLI，而是直接给出可操作错误——CLI 会拿同一份坏凭据再烧六次重试。
- **修复(acp)：长工具回合后上下文圆环不再显示 100%（#158 剩余一半的根因）。** `agy acp` 的 `session/prompt` 响应里 `usage` 是**整个 ACP 会话的累计值**——实测 2 次调用的会话精确返回 `42216+14424 / 0+42217 / 760+7247`。DSH 把最后上报的 usage 当作当前上下文占用（`input + cacheRead + cacheWrite`），于是转发这个信封会在 1,048,576 窗口上产生 4.45M 的 prompt 侧。真正单次调用的数字在 `transcript.jsonl`，但 `extractUsageFromRecord` 只读嵌套的 `usage` / `token_usage` / `metadata.usage`；agy 1.5.x 把 `input_tokens` / `cache_read_tokens` / `output_tokens` 写在**顶层**，所以 tailer 永远拿到 0 条样本、回退到累计信封。现在解析器接受顶层形状，且 prompt 返回后的 flush 最多重试 4×40ms，避免最后一次调用被异步落盘丢掉。
- **性能(辅助调用)：标题/压缩/翻译改到中立且可缓存的工作区。** 这些纯文本调用原先落在会话工作区，agy 每个一次性进程都要加载项目的 GEMINI.md/AGENTS.md：每次约 1.2–2 万未缓存 token、0% 命中。现在跑在 `<state>/agy-link/aux-cwd` 且不带 `--add-dir`（配置 `auxNeutralWorkspace`，默认 true；显式 `workspaceRoot` 优先）。前缀稳定后，后续辅助调用也能命中缓存。
- **性能(acp)：服务端广告了带 effort 后缀的模型 id 时单次原子切换。** 当 `models.availableModels` 含 `gemini-4-hydrogen-xhigh` 时，用一次 `session/set_model` 取代 `model → thought_level` 双切；失败即回退两步路径。
- **可观测性：每个 ACP 回合记录 `[cache] hit=..% ctx=.. in=.. cr=.. cw=.. out=.. reason=<...>`，并按本地日聚合。** `/plugins/agy-link/status` 增加 `cacheStats`（今日 / 最多 14 天 / 最近一轮 / 每会话最近一次），`/agy cache-stats`（别名 `/agy cache`）打印逐日报表，`/agy status` 增加一行今日摘要。仅进程内存，是健康读数，不是计费账本。归因分类（`new-session` / `resume` / `rebuild` / `account-switch` / `model-switch` / `idle` / `retry` / `aux`）是纯函数并有测试，后续优化可以量化而不是猜。
- **修复(quota)：模型级 429 不再冷却整个模型族（「明明还有额度却被冷却」的根因）。** 实测账号 `ele`（Google 族剩 20%）被一次图片模型 429（`You have exhausted your capacity on this model … reset after 4h32m32s`）打进 4h32m 的 `google` 冷宫：该文案被 `looksLikeHardRateLimit` 命中后按族级配额记了冷却，而所有 Gemini 文本模型其实还有额度。现在 `isModelScopedQuotaFailure()` 识别「on this model / 模型 id 含 image / `generate_image` 工具」三类模型级拒绝：只在本回合切号、绝不写族级冷却；`LiveQuotaFailoverState` 增加 `modelScoped` 标记让 `finalize` 不补记；池初始化时 `dropModelScopedCooldowns()` 清掉历史遗留的模型级冷却。
- **修复(quota)：单账号「同步」从 ~19s 降到 ~1-2s。** 实测 `agy -p /usage` 在 `loadCodeAssist` 上耗 ~13s 后触发 shutdown 超时，20s 预算撞满才回退 REST（REST 只用 ~1s）。现在每个账号在 CLI `/usage` 超时后进入 10 分钟负缓存（`CLI_USAGE_TIMEOUT_RETRY_MS`），期间直接走 REST；后台每小时扫描也不再逐号付 20s。
- **测试：** 新增 `test/model-scoped-quota.test.ts`；改写 `test/quota-failover-alignment.test.ts` 第 5 题以钉住新语义（图片子代理 429 → 切号但**不**冷却账号）。规格：新增 [`.spec/cache-and-usage.md`](.spec/cache-and-usage.md)，并在 `.spec/quota-and-risk-control.md` 记录模型级/CLI 负缓存契约。

- **修复(acp)：控制台的「n 进程」现在描述真机状态，残留 `agy acp` 会被真正杀掉。** 2026-11-23 那次「面板 1 进程、实际 2 个服务」的根因：`AcpProcess.close()` 只对非进程组长的子进程发一次 SIGTERM，agy 装了优雅退出钩子会忽略它，而池又先删掉了自己的 map 条目——于是被驱逐的服务继续拿着已失效的凭据轮询 Google（pid 75365 活了 13+ 分钟，每 60s 刷 `You are not logged into Antigravity`，还挂着 6 个 MCP 子进程）。现在：ACP 子进程在 POSIX 以 `detached` 启动（独立进程组），`close()` 复用导出的 `killTree()`（整组 SIGTERM → 3s SIGKILL；Windows 走 `taskkill /T /F`）；新增残留对账只匹配本宿主的**直系** `agy[.exe] acp` 子进程且排除 live/draining 集合，先杀后代再杀根；徽标改为 `active + draining + stray` 并附说明。测试：`test/acp-kill-tree.test.ts`、`test/acp-strays.test.ts`、`test/acp-pool-strays.test.ts`。
- **修复(预热)：Anthropic 族其实从未被真正预热过——`--effort` 是模型级参数，不是族级。** 探针给 `claude-sonnet-5-5` 也加了 `--effort low`，agy 1.5.15 直接拒绝（`--effort is not supported for model …`），于是每轮都在本地失败：17:45 那次 3/3 失败，周窗口从未被激活，还每次写入 30 分钟失败退避。探针层已拆到 `src/features/warmup/probe.ts`，只有 `gemini-*` 带 `--effort`；新出现的拒绝会被学习进 `effort-unsupported` 并「去掉参数重试一次」。已对真实 CLI 验证：`--model claude-sonnet-5-5` 不带该参数返回 SUCCESS。
- **修复(预热)：账号之间按分钟间隔、每轮有硬性探针上限。** 跨账号间隔从 1.5–3s 改为 30–120s（`warmupAccountGapMs`）——同一出口 IP 一分钟内连续点亮 N 个 Google 账号是最像号池 farm 的形态；新增 `warmupMaxProbesPerRun`（默认 12，`0`=不限，env `DSH_AGY_WARMUP_MAX_PROBES`），超限账号记 `Run probe budget exhausted` 并留到下次，预算用尽后不再空等。设置页新增窗口模式、预热模型与探针上限，文案写明真实节奏。
- **修复(调度)：自动预热不再叠加、不再准点、不再锤已下架的模型。** 5 分钟 tick 会在手动预热进行中（现在要跑几分钟）叠上第二轮全池扫描——`runScheduledWarmup()` 在 `isRunning()` 为真时直接返回；日锚点改为按日期确定性的 0–20 分钟抖动（`dailyJitterMinutes`，钳到 23:59），不再每天同一分钟起跑；CLI 报 retired/unknown 的模型会把该族停车 24 小时（`MODEL_UNAVAILABLE_PARK_MS`，手动 force 仍可越权），而不是每 30 分钟重试（一天 48 次）；调度锚点落盘到 `warmup-history.json`（`schedule:daily:<dayKey>` / `schedule:interval`），插件重载不会重复触发；`warmupIntervalHours` 增加 3 小时下限（`0` 仍表示关闭）。测试：`test/warmup-effort-throttle.test.ts`、`test/warmup-auto-schedule.test.ts`。
- **修复(MCP 桥)：任何数组都不允许缺 `items` 发往 Google。** Gemini 对 function declaration 的校验是**整轮**失败（`GenerateContentRequest.tools[0].function_declarations[N].parameters.properties[args].items: missing field`），而清洗器可能因 `anyOf` 合并、`$ref` 解析失败、深度截断漏掉节点。`prepareMcpTools()` 现在把 `enforceArrayItems()` 作为后置不变式，并导出 `findArraysMissingItems()` 供审计。已逐个审计配置里的 7 个第三方 MCP 服务（全部干净），说明观测到的 400 来自合并后的工具列表，而非它们自身的 schema。
- **文档：** `.spec/process-lifecycle.md` §5（ACP 终止/残留不变式与徽标诚实性）、`.spec/quota-and-risk-control.md` §2（模型级 effort、节奏、预算、自动预热调度、停车族、锚点持久化、间隔下限）、`.spec/security-hardening.md`（桥的 `items` 后置不变式）。


## 0.6.69 (2026-11-23)

### English

- **Fix(models): refresh the offline lineup to agy 1.5.15 — `Gemini 4 Neon` and `Orchestrator (Neon)` were missing (issue #174).** The signed-out fallback list mirrored `agy models` on **1.5.7**; agy has since added `gemini-4-neon` (low/medium/high/xhigh) and a second orchestrator role model, `gemini-pro-orchestrator-neon`. Anyone signed out — or on a machine where `agy models` fails, which is exactly when the fallback matters — could not pick Neon at all. The lineup and its test fixture now mirror 1.5.15, verified against **both** `agy models` and the ACP `session/new` → `models.availableModels` payload (they agree exactly, 23 entries).
- **Docs(models): record what the orchestrator entries actually are, and what agy does not expose.** `gemini-pro-orchestrator-neon` / `-g1-pro` are *role* models: selecting one runs the session on Antigravity's orchestrator. They carry no effort tiers, and the desktop app's **Orchestrator Model / Executor Model** pair is not reachable from the CLI or ACP — the ACP `configOptions` carries only `model`, `thought_level` and `mode`. That is now written next to the lineup so the next person does not go looking again.

### 中文

- **修复(模型)：离线模型列表刷新到 agy 1.5.15 —— 此前缺 `Gemini 4 Neon` 与 `Orchestrator (Neon)`（issue #174）。** 未登录时的兜底列表镜像的是 **1.5.7** 的 `agy models`；agy 之后新增了 `gemini-4-neon`（low/medium/high/xhigh）与第二个编排器角色模型 `gemini-pro-orchestrator-neon`。任何未登录、或 `agy models` 取失败的用户（而兜底列表恰恰是在这种时候起作用）都根本选不到 Neon。列表与测试基准已更新到 1.5.15，并同时用 `agy models` 与 ACP 的 `session/new` → `models.availableModels` 双向核对（两者完全一致，共 23 项）。
- **文档(模型)：写清编排器条目到底是什么、以及 agy 没有暴露什么。** `gemini-pro-orchestrator-neon` / `-g1-pro` 是**角色**模型：选中它会让会话跑在 Antigravity 的编排器上。它们没有档位，而桌面端的 **Orchestrator Model / Executor Model** 两段式设置无法从 CLI 或 ACP 触达——ACP 的 `configOptions` 只有 `model`、`thought_level`、`mode`。这一点已写在列表旁边，避免下一个人再去找一遍。

## 0.6.68 (2026-11-23)

### English

- **Fix(acp): read the FLAT token counters agy writes on `PLANNER_RESPONSE` (fixes #175).** The transcript tailer only looked inside `usage` / `token_usage` / `metadata.usage`; since 1.5.12 agy writes the counters as siblings of `step_index`/`type`/`status`, so every ACP step produced no sample and the context meter fell back to an estimate that grew with each tool step — reported as `3.1M / 1.0M (100%)` on a 19-step turn, dropping back to `294.3k` on the next turn with no tools. The record itself is now a candidate, but only when it actually carries a counter, so non-usage steps still yield nothing.
- **Fix(client): register the conversation Definitions through `ctx.inject` instead of a one-shot lookup (merges PR #177, fixes #176).** The client boot entry declares only `inject: ["slots", "locale"]`, so DSH may apply this plugin before `dsh-client-ui-conversation` provides `uiConversation`. `installTranslationUi` / `installAcpCards` looked the service up once; when it was missing they registered nothing **and logged nothing**, for the whole page lifetime — translation records kept reaching the renderer but no card was ever projected. Both now use `ctx.inject(['uiConversation'], scope => scope.effect(...))` and register events with their receiver.

### 中文

- **修复(acp)：读取 agy 在 `PLANNER_RESPONSE` 上写入的顶层 token 计数（修复 #175）。** 转录跟随器此前只在 `usage` / `token_usage` / `metadata.usage` 里找；而 1.5.12 起 agy 把计数平铺在 `step_index`/`type`/`status` 旁边，于是 ACP 每一步都取不到样本，上下文计量回退成"随工具步数增长"的估算——报告者在 19 步的那轮看到 `3.1M / 1.0M (100%)`，下一轮无工具时又跌回 `294.3k`。现在记录本身也是候选，但**只有真的带计数字段时**才采纳，非用量步骤仍返回空。
- **修复(client)：用 `ctx.inject` 注册会话 Definition，而不是一次性查找（合并 PR #177，修复 #176）。** 客户端启动入口只声明了 `inject: ["slots", "locale"]`，因此 DSH 可能在本插件之后才提供 `uiConversation`。`installTranslationUi` / `installAcpCards` 只在 apply 时查一次；服务缺失时**什么都不注册、也不打日志**，且持续整个页面生命周期——翻译记录照常进渲染器，却永远没有卡片。两者现在都改用 `ctx.inject(['uiConversation'], scope => scope.effect(...))` 并用 receiver 注册事件。

## 0.6.67 (2026-11-23)

### English

- **Fix(quota): Argon and Gemini are independent quota books — no cross-family borrowing.** Argon's quota row used to fall back to the Gemini row whenever the summary omitted a dedicated `Gemini 4 Argon` group, in four places (eligibility/ordering, single-model bench, model-row display, and family ingestion, which re-homed Argon model rows under `google`). On agy 1.5.14 they are provably separate: accounts whose Gemini weekly pool had hit 0% still reported Argon weekly at 100%, and no account lists an Argon model under `google`. The borrow could therefore bench a healthy Argon on a drained Gemini pool or mask a drained Argon behind a full one. Absent Argon data is now "unknown" (not benched, unknown reset, ordered after known resets) and Argon model rows are filed under `argon` only; when the backend omits the group, Argon's own model-row weekly reading becomes its row, never the Gemini aggregate.
- **Fix(ui): a quota card can no longer contradict itself.** (1) A Pro account carrying a 5h bar was labelled "free-tier account · weekly quota only" — the notice now picks neutral wording whenever the account has 5h evidence, matching `resolveAccountPlanTier`. (2) A quota row whose reset boundary had already passed rendered a bare percentage with no time marker (a 33-hour-stale 91% looked live) — it now reads "window already reset · data from <time>", and only a full 100% reads "reset · available". (3) A paid account refused with `403 PERMISSION_DENIED` was frozen for a week (the free-tier cadence), leaving its Gemini rows on a multi-day-old snapshot while Argon kept advancing — it now re-probes hourly, while genuinely free-tier accounts keep the 7-day cadence.
- **Behavior note: a single card may legitimately show families of different ages.** `updateAccountQuotas` merges per family and `mergeFallbackFamilyQuota` keeps the last complete value when the summary is not authoritative, so "Argon just refreshed, Gemini is two days old" is expected. The UI therefore surfaces each row's own freshness instead of dressing them up as one instant.

### 中文

- **修复(配额)：Argon 与 Gemini 是两本独立配额账，禁止跨族借用。** 当汇总里没有独立的 `Gemini 4 Argon` 组时，Argon 的配额行会回退去读 Gemini 行——这个错误被复制在四个地方（选号排序/资格判断、单模型让路、模型行展示、以及把 Argon 模型行归到 `google` 族的摄入逻辑）。在 agy 1.5.14 上二者可证明是独立的：Gemini 周额度已打到 0% 的账号，Argon 周额度仍是 100%，且没有任何账号把 Argon 模型列在 `google` 下。因此这种借用会把健康的 Argon 拖下水、或把见底的 Argon 掩护起来。现在缺失的 Argon 数据一律视为「未知」（不判让路、重置时间未知、排在有已知重置的账号之后），Argon 模型行只归 `argon` 族；后端不发该组时，用 Argon 自己模型行的周额度读数建行，绝不读 Gemini 聚合值。
- **修复(界面)：同一张配额卡片不会再自相矛盾。** （1）挂着 5 小时额度条的 Pro 账号曾被写成「免费账号 · 仅限周配额」——现在只要账号有 5h 证据就改用中性文案，与 `resolveAccountPlanTier` 口径一致。（2）重置时间已过期的窗口此前只渲染一个不带任何时间标记的百分比（一个 33 小时前的 91% 看起来像实时数据）——现在写「窗口已重置 · 数据停留在 <时间>」，只有满 100% 才写「已重置 · 可用」。（3）付费账号收到 `403 PERMISSION_DENIED` 后曾被按免费号冻结 7 天，导致其 Gemini 行停在数天前的快照、而 Argon 还在推进——现在付费号改为每小时重探，真正的免费号仍保持 7 天节奏。
- **行为说明：一张卡片上出现不同新鲜度的族是合理的。** `updateAccountQuotas` 按族合并，`mergeFallbackFamilyQuota` 在摘要非权威时保留上一份完整值，所以「Argon 刚刷新、Gemini 是两天前的」属于预期状态。界面因此改为逐行标注各自的真实数据时间，而不是伪装成同一时刻。
- **测试：** 新增 12 条（Argon 独立性、卡片一致性、付费号 1 小时重探），并更新守着旧折叠行为的既有用例。


## 0.6.66 (2026-11-22)

### English

- **Fix(usage): derive the total when the CLI reports one that cannot be right (merges PR #170).** A reported `totalTokens` that disagrees with `input + output` made the per-turn total either too small or too large; the mapper now derives the total from the parts it can trust and only falls back to the reported figure when they are consistent. 76 new tests.
- **Fix(acp): skip an unchanged session config before a turn (merges PR #171, fixes half of #167).** `session/set_config_option` is not idempotent on agy's side — it logs `Switching model in session …` and re-runs the switch even for an unchanged value, and DSH opens the session again on every turn. The applied mode/model/effort are now remembered per session, so an unchanged turn sends nothing, a model change re-sends the effort (agy resets it), and a resumed session still sends its settings once.
- **Fix(wakeup): the wake notice carries a producer-owned source kind (merges PR #172).** The wake prompt is instruction text the model must act on, so it is never stripped as context noise; a dedicated `common/agy-link-source.ts` kind keeps that decision in one place instead of relying on the generic plugin kind.
- **Test(isolation): a slot-contract test no longer reads the developer's real token file.** `cliSlotHoldsAccount refuses when neither durable primary credential nor disk token exists` took the `stored !== null` branch on any machine where agy had signed in (and passed on a clean CI runner). It now stubs `getStoredToken` so the environment is pinned.
- **Not merged: PR #168.** Its `protocol.ts` change writes `usage_update.used` back into `input_tokens` — the exact defect #165 fixed (#158). Its goals overlap #165; a rebase against current `main` is needed to see whether anything is left.

### 中文

- **修复(用量)：CLI 报告的 total 与 input+output 不一致时改为推导（合并 PR #170）。** 上报的 `totalTokens` 与 `input + output` 矛盾时，单轮总量会偏小或偏大；映射层现在用可信的分量推导总量，只有在两者一致时才采用上报值。新增 76 条测试。
- **修复(acp)：回合前跳过未变更的会话配置（合并 PR #171，修复 #167 的一半）。** agy 侧的 `session/set_config_option` 不幂等——即使值未变也会记录 `Switching model in session …` 并重跑切换，而 DSH 每轮都会重新打开会话。现在按会话记住已应用的 mode/model/effort：未变更的回合不发任何请求，模型变更会重发 effort（agy 会重置它），续接会话仍会发送一次设置。
- **修复(wakeup)：唤醒通知带上生产方自有 source kind（合并 PR #172）。** 唤醒 prompt 是模型必须照做的指令文本，绝不能被当作上下文噪声剥离；用 `common/agy-link-source.ts` 的专用 kind 把这一判断收敛到一处，而不是依赖通用 plugin kind。
- **测试(隔离)：一条 slot 契约测试不再读取开发者的真实 token 文件。** `cliSlotHoldsAccount refuses when neither durable primary credential nor disk token exists` 在任何 agy 登录过的机器上都会走 `stored !== null` 分支（而在干净的 CI runner 上通过）。现在 stub 了 `getStoredToken`，把环境固定住。
- **未合并：PR #168。** 它的 `protocol.ts` 改动把 `usage_update.used` 又写回 `input_tokens`——正是 #165 修掉的缺陷（#158）。目标与 #165 重叠，需要基于当前 `main` rebase 后重新评估是否还有剩余价值。

## 0.6.65 (2026-11-22)

### English

- **Node-script `agyBin` shims now run on every platform.** A `.mjs`/`.js`/`.cjs` binary was only routed through the running Node process on Windows; on Linux/macOS it was spawned directly, which needs an exec bit and a shebang it does not have (EACCES/ENOEXEC). It is now detected as a Node script everywhere — this is what turned the Linux CI run red for the one-shot tests.
- **Credential-slot contract test is platform-aware.** `cliSlotHoldsAccount` deliberately claims a keyring-only primary on Linux/macOS (agy keeps that credential in the OS keyring, #143); refusing there would kill CLI quota for every keyring-only primary. The test now asserts refusal on Windows and the sibling-ownership refusal on every platform.

### 中文

- **`.mjs/.js` 形式的 `agyBin` 现在各平台都能跑。** 之前只有 Windows 会把它交给当前 Node 进程执行；Linux/macOS 直接 spawn 需要可执行位与 shebang，而它两者都没有（EACCES/ENOEXEC）。现在所有平台都按 Node 脚本处理 —— 这正是让 Linux CI 上 one-shot 测试变红的原因。
- **凭据槽契约测试按平台区分。** `cliSlotHoldsAccount` 在 Linux/macOS 上有意认领「仅存于系统钥匙串」的主账号（agy 把该凭据放在 OS keyring 里，#143）；若在那里拒绝，所有仅钥匙串登录的主账号都会失去 CLI 配额。现在测试在 Windows 断言拒绝、在所有平台断言「槽属于兄弟账号时必须拒绝」。

## 0.6.64 (2026-11-22)

### English

- **Plan tier badge is now correct for Flash-only paid plans.** A paid account whose quota shows a 5-hour window was badged **Free** because the Gemini group description only mentions "Flash" — Free is weekly-ONLY, so a 5-hour window is the paid marker. Tiers are now derived from defining evidence: Argon in its own bucket ⇒ Pro, Argon folded into the shared Gemini group ⇒ Ultra, any 5-hour window ⇒ Pro, weekly-only ⇒ Free. A stored tier whose own defining marker has disappeared is treated as stale and recomputed (a "Free" badge on a 5-hour account, or an "Ultra" badge with no Argon anywhere), while a Pro/Enterprise tier detected from richer CLI groups is never downgraded by a weaker probe. Corrected at boot and on every quota update.
- **Duplicate Google accounts are surfaced.** The same account can sit in the pool twice (primary + isolated copy, or a re-add); both share ONE quota and one credential identity, so capacity is over-reported and the Windows credential slot thrashes between two rows that are the same person. Cards with a sibling now carry a **Duplicate** badge naming the other aliases, boot hygiene logs a warning, and `/agy doctor` lists every duplicate group.

### 中文

- **只有 Flash 的付费套餐不再被误标成 Free。** 之前只要 Gemini 分组描述里只有「Flash」就判 Free，可该账号明明有 5 小时窗口——Free 是「只有周额度」，**有 5 小时窗口就是付费**。现在按每个档位的定义性证据判定：Argon 独立成桶 ⇒ Pro；Argon 折进共享的 Gemini 分组 ⇒ Ultra；有任何 5 小时窗口 ⇒ Pro；只有周额度 ⇒ Free。若已存档位丢失了它自己的定义性证据（5 小时账号标着 Free、或完全没有 Argon 却标着 Ultra），判为陈旧并重算；而从 CLI 分组里正确识别出的 Pro/Ultra 不会被更弱的探测降级。开机时与每次配额更新都会纠正。
- **重复 Google 账号可见。** 同一个账号可能在池里出现两次（主账号 + 隔离副本，或重复添加），两者共享**同一份配额与同一份凭据身份**，于是容量被算成两倍、Windows 凭据槽在两行同一个人之间反复改写。现在有兄弟账号的卡片会显示 **重复** 徽标并列出其它别名，开机整洁日志会告警，`/agy doctor` 会列出所有重复组。

## 0.6.63 (2026-11-22)

### English

- **Startup no longer fans out over the pool.** The boot probe used to run `agy --version` → `agy models` → `warmAccounts(all accounts)`; because agy forks every server in the user MCP registry for a `models` call, eight accounts meant tens of seconds of background churn and a fresh MCP process tree per probe. The probe now (a) waits for an idle moment and backs off while a turn is in flight, and (b) refreshes only the ACTIVE account eagerly — other accounts stay lazy (`ensureAccountCatalog` on first use) unless the opt-in pool-wide catalog needs them.
- **Deferred maintenance pass.** Staging/log sweeps, the ecosystem mirror, stale `presence/*.lock` files (agy never removes them — hundreds accumulate across a pool) and orphaned MCP servers now run once after boot and then on a 30-minute interval, instead of on the plugin-load path. New `reapOrphanMcp` config (default `true`) only kills MCP-server processes whose parent is already dead and that have been running for more than five minutes; an unknown start time never triggers a kill.
- **Windows proxy env no longer duplicates case.** Writing `HTTPS_PROXY` next to an inherited `https_proxy` produced two case-differing keys in every child environment block, which breaks PowerShell's `env:` provider ("An item with the same key has already been added") and `Start-Process`. Windows now collapses to a single uppercase entry (its env lookups are case-insensitive); POSIX still gets both spellings. When a proxy is configured, loopback (`127.0.0.1`, `localhost`, `::1`) is added to `NO_PROXY` so the MCP bridge, media routes and OAuth callback never travel through it.
- **`/agy doctor` reports startup cost.** The report now lists the MCP registry (every agy spawn forks all of it), flags `@latest` entries that re-resolve against npm on every spawn (~1.4 s each), counts stale presence locks, and notes how many pool accounts have isolated homes.

### 中文

- **启动不再对全池扇出。** 原来开机流程是 `agy --version` → `agy models` → `warmAccounts(全部账号)`；由于 `agy models` 会 fork 用户 MCP 注册表里的每一个 server，8 个账号就是几十秒后台 churn 加一棵新的 MCP 进程树。现在探测会（a）等待空闲、有回合在跑就退避重试，（b）只主动刷新**当前账号**，其余账号保持惰性（首次使用时 `ensureAccountCatalog` 按需加载），只有开启 opt-in 的全池模型目录才需要全量预热。
- **维护任务延后执行。** staging/日志清扫、生态镜像同步、陈旧的 `presence/*.lock`（agy 从不清理，池子里能积几百个）与孤儿 MCP 进程，改为开机后延迟执行一次、之后每 30 分钟一次，不再占用插件加载路径。新增 `reapOrphanMcp` 配置（默认 `true`）：只清理「父进程已死且已运行超过 5 分钟」的 MCP server 进程；启动时间无法解析时一律不动。
- **Windows 代理环境变量不再大小写重复。** 把 `HTTPS_PROXY` 写在继承来的 `https_proxy` 旁边，会让每个子进程的环境块出现两个仅大小写不同的键，导致 PowerShell 的 `env:` 提供程序报「已添加了具有相同键的项」、`Start-Process` 直接失败。Windows 现在收敛为单个大写键（其环境变量查询本就大小写不敏感），POSIX 仍保留两种拼写。配置代理时会自动把 `127.0.0.1`、`localhost`、`::1` 加入 `NO_PROXY`，MCP 桥接、媒体路由与 OAuth 回调不再走代理。
- **`/agy doctor` 报告启动开销。** 报告新增 MCP 注册表清单（每次 agy 启动都会 fork 全部）、`@latest` 未锁定版本条目（每次启动都要重新解析 npm 版本，约 1.4 s）、陈旧 presence 锁数量，以及有隔离 home 的账号数。

## 0.6.62 (2026-11-22)

### English

- **ACP is the default transport.** `transport` now resolves to `acp` out of the box, so background commands, subagents, timers and the post-turn report path work without any configuration, and per-call usage/cache metrics stay accurate (#158). A pre-stream ACP failure, or an ACP turn that produces nothing, still falls back to `cli -p` for that turn. Opt back into the one-shot CLI with `/agy config transport cli`, `/agy transport cli`, `DSH_AGY_TRANSPORT=cli` or Settings → Runtime controls. `backgroundWakeup` remains opt-in.
- **Rename by clicking the name.** The separate "Rename" button is gone: the account label in each card header is itself the editor (click it, or focus it and press Enter/Space, to open the inline field). The label carries the rename hint as its tooltip.
- **Re-login is always available.** The "Sign in again" action no longer appears only after an authentication failure — every account shows it, so a healthy account can be re-authenticated, re-bound to a different Google identity, or refreshed after a server-side token revocation. On an account that actually needs auth it keeps the highlighted primary styling.

### 中文

- **ACP 成为默认传输通道。** `transport` 默认解析为 `acp`，开箱即用：后台命令、子代理、定时器与回合后汇报链路无需任何配置即可工作，逐次调用的用量/缓存统计也保持准确（#158）。若 ACP 在流式启动前失败，或该回合零产出，仅该回合自动回退 `cli -p`。需要回到单轮 CLI 时用 `/agy config transport cli`、`/agy transport cli`、`DSH_AGY_TRANSPORT=cli` 或设置页切换。`backgroundWakeup` 仍保持 opt-in。
- **点名字即可重命名。** 去掉独立的「重命名」按钮：账号卡片标题里的名称本身就是编辑入口（点击，或聚焦后按 Enter/空格，即展开行内输入框），名称的 tooltip 同时提示可重命名。
- **重新登录按钮常驻。** 「重新登录」不再只在认证失败后才出现——所有账号都会显示，便于对健康账号主动重新认证、换绑 Google 身份，或刷新被服务端吊销的 token；真正需要认证的账号仍保持高亮主按钮样式。

## 0.6.61 (2026-11-22)

### English

- **Fix(quota): the CLI `/usage` path now uses the same Argon rule as the REST summary path (fixes #169).** v0.6.38 taught the summary chain that a dedicated Argon pool is proven only by the group **name** or a bucket id — a shared `Gemini Models` group merely *enumerates* its members ("… Gemini 4 Argon …") in its description. The **CLI** mapping (`usageGroupsToFamilies`) was missed by that fix and still matched `desc.includes('argon')`, so on the default `quotaViaCli` path the whole Gemini pool was written into the `argon` family: `google` froze at an old snapshot, an extra Argon bar appeared, chatting with Gemini 4 Neon drained *Argon*, and `dedicatedGroups: ["argon"]` poisoned account selection and the cooldown gate. Both paths now agree, and a real dedicated Argon group (by name or `argon-*` bucket) is still recognised.
- Also widened one timing guard in `test/proxy-keychain.test.ts` (`durationMs < 2000` → a bound that only distinguishes "fired on the 400ms budget" from "fired on the 15-minute idle budget"). It was measuring machine load: a saturated host reported 9.7s while `timedOut` stayed correct.

### 中文

- **修复(配额)：CLI `/usage` 路径改用与 REST summary 路径相同的 Argon 判据（修复 #169）。** v0.6.38 已让 summary 链路认识到：**独立 Argon 池只由组名或 bucket id 证明**——共享的 `Gemini Models` 组只是在 description 里*枚举*成员（"… Gemini 4 Argon …"）。但那次修复**漏了 CLI 侧的映射**（`usageGroupsToFamilies`），它仍匹配 `desc.includes('argon')`，于是在默认的 `quotaViaCli` 路径上整个 Gemini 池被写进 `argon` 族：`google` 冻结在旧快照、多出一条 Argon 条、用 Gemini 4 Neon 聊天却掉 Argon 的额度、`dedicatedGroups: ["argon"]` 还会污染选号与冷却闸门。现在两条路径判据一致，且真实独立 Argon 组（按组名或 `argon-*` bucket）仍能识别。
- 顺带放宽了 `test/proxy-keychain.test.ts` 里一处时序断言（`durationMs < 2000` → 只区分「按 400ms 预算触发」还是「按 15 分钟空闲预算触发」）。它实际在测机器负载：饱和的宿主上报了 9.7 秒，而 `timedOut` 始终正确。

## 0.6.60 (2026-11-22)

### English

- **Fix(acp): report the real token usage instead of the context-window figure (merges PR #165, fixes #158).** agy 1.5.x's `usage_update` carries only `{ used, size }` — a context-window occupancy figure, **not** a usage sample. Writing `used` into `input_tokens` made the run's final usage `{ inputTokens: used, outputTokens: 0 }`, which zeroed the cache-hit rate and the token speed and inflated the uncached input count (multi-step runs accumulated 10M+). `used` is now recorded as a diagnostic-only `lastContextUsed` and never promoted to a usage sample; a future update that really carries cache-read/output counts is still honoured. 178 lines of new tests.
- **Feat(wakeup): cross-turn background wakeup, opt-in (merges PR #164, supersedes #156).** When an agy `schedule` timer, a detached task/subagent, or a persistent ACP update finishes **after** the turn returned, an idle DSH session can now be woken with a followup prompt. Three slices in one PR: keep one-shot `schedule` timers alive across turns, wake on detached task/message/subagent completion, and keep an ACP session alive while its background work runs.
  - **It is off by default** (`backgroundWakeup: false`): a session that speaks on its own after the turn is a behaviour change every user has to ask for. Turn it on in Settings → Runtime controls, with `/agy wakeup <on|off|status>`, or `DSH_AGY_BACKGROUND_WAKEUP=1`.
  - Guardrails: 30-minute TTL, at most 12 wakeups per session between real human turns, archived sessions skipped, an active run blocks the wake, message ids de-duplicated, and language-server restart notices ignored so dead CLI subagents cannot cause retry loops.

### 中文

- **修复(acp)：报告真实的 token 用量，而不是上下文窗口占用（合并 PR #165，修复 #158）。** agy 1.5.x 的 `usage_update` 只携带 `{ used, size }`——这是**上下文窗口占用**，不是用量样本。把 `used` 写进 `input_tokens`，会让该轮最终用量变成 `{ inputTokens: used, outputTokens: 0 }`，于是缓存命中率与输出速度归零、未缓存输入虚高（多步运行可累加到 10M+）。现在 `used` 只作为诊断字段 `lastContextUsed` 记录，绝不提升为用量样本；若未来版本真的携带 cache-read/output 计数，仍会被采纳。新增 178 行测试。
- **特性(唤醒)：跨轮后台唤醒，可选开启（合并 PR #164，取代 #156）。** 当 agy 的 `schedule` 定时器、游离任务/子代理、或持久 ACP 更新在**回合结束之后**才完成时，空闲的 DSH 会话现在可以被一条 followup prompt 唤醒。一个 PR 内含三片：让一次性 `schedule` 定时器跨轮存活、在游离任务/消息/子代理完成时唤醒、在 ACP 会话仍有后台工作时保活。
  - **默认关闭**（`backgroundWakeup: false`）：会话在回合结束后自己说话，是每个用户都必须主动要求的行为变更。可在 设置 → 运行时控制、`/agy wakeup <on|off|status>`、或 `DSH_AGY_BACKGROUND_WAKEUP=1` 开启。
  - 护栏：30 分钟 TTL、每会话在两次真人回合之间最多 12 次唤醒、归档会话跳过、活跃 run 阻止唤醒、消息 id 去重、语言服务器重启通知被忽略（避免死掉的 CLI 子代理引发重试循环）。

## 0.6.60 (2026-11-22)

### English

- **Fix(usage): the ACP transport reports the real token usage again (closes #158).** `agy acp` streams `session/update` with `usage_update` carrying only `{ used, size }` — the context-window occupancy at the end of an internal call, not a measurement of the call. The plugin promoted that number to `input_tokens`, and since a run reports `lastStepUsageRaw ?? resultRaw`, the placeholder shadowed the real `PromptResponse.usage`: the cache-hit rate stayed at 0%, the token speed read 0 tok/s, and the uncached input count was inflated (one multi-step turn could add up to 10M+).
  - **`src/features/acp/protocol.ts`**: `usage_update` now records `used` in a new diagnostic field `lastContextUsed` and leaves `lastUsage` alone. An update that really carries `outputTokens` / `cachedReadTokens` still counts as a sample.
  - **`src/host/recording.ts`**: `finalUsage()` prefers the last per-call sample only when it carries a token breakdown (`hasUsageBreakdown()`: output / cache read / cache write / thinking / total). An input-only sample now yields to the envelope, so the per-call-vs-cumulative protection the class was built for still holds.
  - **Token speed has an honest fallback**: when no step reported output tokens, `speedStats()` measures the envelope's output count over the run's own event span (never below a 500 ms window) instead of reporting 0 tok/s.
  - **No more placeholder `0/0` usage chunks**: a tool cut or a failed turn with no measurement now omits the usage chunk. DSH reads an absent chunk as "no new measurement", while an explicit `0/0` resets the context meter and drags the speed down.
- **Regression tests**: `test/usage-acp.test.ts` (11 cases) pins the whole chain — a context reading never rides along on streamed steps, an update with real counts still does, a full ACP turn's final usage equals the `PromptResponse` usage, an input-only sample yields to the envelope, the no-measurement cases emit no chunk, and the speed fallback reports the envelope rate.

### 中文

- **修复(用量)：ACP 传输重新上报真实的 token 用量（关闭 #158）。** `agy acp` 的 `session/update` 里，`usage_update` 只带 `{ used, size }`——那是内部调用结束时的**上下文占用**，不是这次调用的用量。插件曾把它写进 `input_tokens`，而一次运行上报的是 `lastStepUsageRaw ?? resultRaw`，于是这个占位值盖掉了真实的 `PromptResponse.usage`：缓存命中率长期 0%、输出速度显示 0 tok/s、未命中 token 虚高（多步切分可累加到 10M+）。
  - **`src/features/acp/protocol.ts`**：`usage_update` 改为把 `used` 记进新的诊断字段 `lastContextUsed`，不再碰 `lastUsage`；确实携带 `outputTokens` / `cachedReadTokens` 的更新仍算真实样本。
  - **`src/host/recording.ts`**：`finalUsage()` 只在最后一条 per-call 样本确实带分项计数时才优先（`hasUsageBreakdown()`：output / cache read / cache write / thinking / total），只有 input 的样本让位给信封值——这个类原本要防的「per-call 与累计值混用」依然成立。
  - **输出速度有了诚实的兜底**：没有任何 step 报过 output token 时，`speedStats()` 用信封的 output 数除以本轮事件跨度（窗口不小于 500ms）计算，而不是报 0 tok/s。
  - **不再发占位的 `0/0` usage chunk**：没有测量的工具切步或失败回合直接省略该 chunk。DSH 把「没有 chunk」理解为「没有新的测量」，而显式 `0/0` 会重置上下文计量并把速度拖到 0。
- **回归测试**：`test/usage-acp.test.ts`（11 个用例）钉住整条链路——上下文读数不会附着在流式 step 上、带真实计数的更新仍算样本、整轮 ACP 的最终 usage 与 `PromptResponse` 一致、只有 input 的样本让位给信封、无测量的两种情况不发 chunk、速度兜底给出信封速率。

## 0.6.59 (2026-11-22)

### English

- **Fix(open): a stale path is never handed to the OS opener (merges PR #159).** On Windows `explorer.exe /select,<missing>` does not fail — it silently opens the Desktop folder, so clicking a link whose file had since moved looked like the plugin randomly opening the user's Desktop. `executeOpenInSystem()` now checks the target exists first and answers with a real error otherwise. The opener is also injectable, so the unit test no longer launches a real Explorer/Finder/xdg-open on the developer's machine during a test run.
- **Fix(quota): never spawn `agy` with a token that is about to die (merges PR #160).** agy authenticates from the machine credential store at process start and gives that read a fixed 10s budget; when the stored access token is expired or expires inside that window the refresh can lose the race and agy falls back to **interactive OAuth** — it opens a browser and waits for a human. Measured on the reporter's machine: 9 of 375 hourly polls did this (2.4%), **every one with ≤60s of token life left**, and none of the 746 polls with ≥1min left. The hourly CLI poll now refreshes a comfortable margin ahead (`CLI_TOKEN_SAFETY_MS` = 2 minutes, far above both the observed failure band and the 1.5–5s refresh round-trip) and, when it cannot reach that window, **skips the CLI for that round and lets the REST path answer** — a skipped round costs nothing, a browser window costs the user's attention.

### 中文

- **修复(open)：过期路径不再交给系统打开器（合并 PR #159）。** Windows 上 `explorer.exe /select,<缺失>` 不会失败，而是**静默打开桌面文件夹**，于是点击一个文件已被移动的链接看起来像插件随机打开了用户的桌面。`executeOpenInSystem()` 现在先确认目标存在，否则返回真实错误。打开器也改为可注入，因此单元测试不再在开发者机器上真的拉起 Explorer/Finder/xdg-open。
- **修复(配额)：绝不用即将失效的 token 去 spawn `agy`（合并 PR #160）。** agy 在进程启动时从系统凭证库取 token，该读取有固定 10 秒预算；当存储的 access token 已过期或在该窗口内过期时，刷新可能输掉这场竞争，agy 便回退到**交互式 OAuth**——弹浏览器等人来处理。报告者机器实测：375 次每小时轮询里 9 次发生（2.4%），**全部是 token 剩余寿命 ≤60 秒的情形**，而 746 次 ≥1 分钟的轮询一次都没有。现在每小时的 CLI 轮询会提前一个舒适边际刷新（`CLI_TOKEN_SAFETY_MS` = 2 分钟，远高于观察到的失败带与 1.5–5 秒的刷新往返），若无法进入该窗口则**跳过本轮 CLI、让 REST 路径作答**——跳过一轮没有代价，弹一个浏览器窗口要的是用户的注意力。

## 0.6.59 (2026-11-22)

### English

- **Fix(quota): the hourly CLI quota poll can no longer make `agy` open the user's browser.** Every hour the plugin runs `agy -p /usage` for the account that owns the machine credential store. `agy` reads that store at startup with a FIXED 10s budget and runs the token refresh in a separate goroutine; when the stored access token was already dying the budget lost the race, `agy` fell back to INTERACTIVE OAuth and opened the system browser to wait for a human. Measured on one machine: **9 of 375 hourly polls (2.4%) opened a browser, every single one with at most 60s of token life left, and 0 of the 746 polls that had at least 1 minute left**.
  - **New pure module `src/features/quota/cli-token.ts`**: `CLI_TOKEN_SAFETY_MS = 120_000` (two minutes sits far outside the observed failure band and far above the measured 1.5-5s refresh round-trip), `tokenRemainingMs()`, `isTokenSafeForCli()` and `prepareCliToken()`. A credential with no known expiry counts as UNSAFE: `agy` would refresh at startup, which is exactly the browser-popping path, and "no expiry means valid forever" is the misreading that turned issue #112 into a permanent 401 loop.
  - **`QuotaService.readCliUsageFamilies` now brings the credential into the safety window before it spawns anything** (`src/host/quota.ts`): read the stored token, refresh once when it is dying, write the result into the OS store `agy` actually loads, re-read, and only then spawn. If any step fails the CLI stands down for that round and the REST path answers - a skipped round costs one quota sample an hour, a browser window costs the user their attention.
  - **The slot write-back is a host seam** (`syncSlot`): `persistRefreshedToken` only rewrites the on-disk document, which on Windows is a mirror - `agy` authenticates from Credential Manager. The host wires the write and it runs inside the `credentialSlotMutex` this read already holds. Left unwired in tests, so no unit test can write the real machine slot.
  - **`getValidAccessToken` / `isAccessTokenFresh` take the required validity as a parameter** (`src/features/quota/token.ts`, default unchanged at 60s): an HTTP call needs 60s, but a child process spends seconds before its first request, so the CLI path asks for the full two minutes. Without this the refresh would return a token with 90s left that the gate then rejects - a wasted refresh round-trip and a skipped CLI anyway.
  - Eleven new cases in `test/quota-cli-token.test.ts` pin the decision (expiry unknown, one second short, exactly at the boundary), the refresh window (90s is fresh for HTTP, not for a spawn) and the ordering (refresh, slot write, verification read, spawn).

### 中文

- **修复(配额)：每小时的 CLI 配额轮询不会再让 `agy` 打开用户的浏览器。** 插件每小时对「拥有系统凭据库」的账号执行一次 `agy -p /usage`。`agy` 启动时读该凭据库只有**固定的 10 秒预算**，而令牌刷新跑在另一个 goroutine 里；当已存的 access token 临近过期时，这 10 秒会输掉竞态，`agy` 于是回退到**交互式 OAuth**——打开系统浏览器等人操作。单机实测：**375 次每小时轮询中有 9 次（2.4%）弹出浏览器，全部落在令牌剩余不超过 60 秒的情况；而剩余至少 1 分钟的 746 次一次都没有**。
  - **新增纯函数模块 `src/features/quota/cli-token.ts`**：`CLI_TOKEN_SAFETY_MS = 120_000`（两分钟远高于实测失败带，也远高于实测 1.5-5 秒的刷新往返），以及 `tokenRemainingMs()`、`isTokenSafeForCli()`、`prepareCliToken()`。**没有过期时间的凭据一律视为不安全**——`agy` 会在启动时刷新，那正是弹浏览器的路径；而「没有过期时间等于永久有效」这种误读，正是 issue #112 变成永久 401 循环的原因。
  - **`QuotaService.readCliUsageFamilies` 在拉起任何进程之前先把凭据送进安全窗**（`src/host/quota.ts`）：读已存令牌，临期则刷新一次，把结果写进 `agy` 真正读取的系统凭据库，复读校验，才 spawn。任一步失败则本轮放弃 CLI、由 REST 兜底：少一次采样每小时只损失一个数据点，而一个浏览器窗口损失的是用户的注意力。
  - **写槽是宿主侧的注入点**（`syncSlot`）：`persistRefreshedToken` 只改磁盘文档，而在 Windows 上磁盘只是镜像——`agy` 是从 Credential Manager 取凭据的。宿主负责这次写入，它跑在本读取已持有的 `credentialSlotMutex` 内。测试里不注入该回调，因此任何单测都不可能写到真实的机器凭据槽。
  - **`getValidAccessToken` / `isAccessTokenFresh` 把所需有效期改成参数**（`src/features/quota/token.ts`，默认仍是 60 秒）：一次 HTTP 调用 60 秒够用，但子进程从启动到发出第一个请求要花几秒，所以 CLI 这条路径要求完整的两个小时窗。没有这一层，刷新会交回一个只剩 90 秒的令牌、随即被门禁拒掉——白跑一次刷新，CLI 照样跳过。
  - **`test/quota-cli-token.test.ts` 新增十一个用例**：既钉住判定（无过期时间、差一秒、恰好等于边界），也钉住刷新窗口（90 秒对 HTTP 算新鲜、对 spawn 不算），以及顺序（刷新、写槽、复读校验、spawn）。

## 0.6.58 (2026-11-22)

### English

- **Feat(accounts): a pool account's label is now editable from the console (fixes #152, part 1).** `pool.setAccountAlias()` existed but nothing exposed it — the alias could only be set while adding an account, so a typo, or a Google account that was renamed, left a stale label forever.
  - **New route `POST /plugins/agy-link/pool/alias`** (`{ id, alias }`): non-empty, ≤64 chars, 404 for an unknown id. A successful rename clears `defaultAlias`, which is exactly what makes the card stop rendering the generated "Backup Google account N" label and show the typed one instead.
  - **Inline rename in the card**: a "Rename" action opens an input under the card and saves through the host. The proxy editor and this one were the same layout written twice, so both now share `src/client/sections/inline-editor.ts` (which also keeps `AccountsPanel.ts` inside the file-size budget).
  - Four locales carry the copy. `saveAlias` lives with the other account-lifecycle actions, not with quota actions — renaming has nothing to do with quota, and keeping it there would have pushed `quotaActions` past the line budget.

### 中文

- **特性(账号)：池账号的显示名称现在可在控制台编辑（修复 #152 第一部分）。** `pool.setAccountAlias()` 早就存在，但没有任何入口暴露它——别名只能在添加账号时设定，于是打错字、或 Google 账号改名后，卡片上的旧名字会一直留着。
  - **新增路由 `POST /plugins/agy-link/pool/alias`**（`{ id, alias }`）：非空、≤64 字符、未知 id 返回 404。改名成功会清除 `defaultAlias`——这正是让卡片不再渲染自动生成的「备用 Google 账号 N」、改为显示用户输入的机制。
  - **卡片内联重命名**：一个「重命名」动作在卡片下展开输入框，经宿主保存。代理编辑器与它原本是同一套布局写了两遍，现在共用 `src/client/sections/inline-editor.ts`（同时让 `AccountsPanel.ts` 保持在行数预算内）。
  - 四语言文案齐全。`saveAlias` 归入账号生命周期动作而非配额动作——改名与配额无关，放在配额里会把 `quotaActions` 顶出行数预算。

## 0.6.56 (2026-11-21)

### English

- **Feat(accounts): a pool account's label is now editable from the console (fixes #152, part 1).** `pool.setAccountAlias()` existed but nothing exposed it — the alias could only be set while adding an account, so a typo or a renamed Google account left a stale label forever.
  - **New route `POST /plugins/agy-link/pool/alias`** (`{ id, alias }`) with the validations the UI relies on: non-empty, ≤64 chars, and a 404 for an unknown id. A successful rename clears `defaultAlias`, which is what makes the card stop rendering the generated "Backup Google account N" label and show the typed one.
  - **Inline rename in the card**: a "Rename" action opens an input under the card, saving through the host and refreshing the pool. The proxy editor and this one were the same layout twice, so both now share `src/client/sections/inline-editor.ts` (which also keeps `AccountsPanel.ts` inside the file-size budget).
- **Test(dx): the SIGKILL-escalation test no longer asserts a wall-clock upper bound.** `durationMs` spans spawn→exit, so on a saturated host it read **16 minutes** during a full coverage run while the escalation itself was correct. The lower bound (must wait out the 3s window) and the semantic `signal === 'SIGKILL'` assertion stay; "hangs forever" is covered by the race guard, which reaps the child.

### 中文

- **特性(账号)：池账号的显示名称现在可在控制台直接编辑（修复 #152 第一部分）。** `pool.setAccountAlias()` 早就存在，但没有任何入口暴露它——别名只能在添加账号时设定，于是打错字或 Google 账号改名后，卡片上的旧名字会一直留着。
  - **新增路由 `POST /plugins/agy-link/pool/alias`**（`{ id, alias }`），带 UI 依赖的校验：非空、≤64 字符、未知 id 返回 404。改名成功会清除 `defaultAlias`，这正是让卡片不再渲染自动生成的「备用 Google 账号 N」、改为显示用户输入的关键。
  - **卡片内联重命名**：一个「重命名」动作在卡片下展开输入框，经宿主保存后刷新池。代理编辑器与它原本是同一套布局写了两遍，现在共用 `src/client/sections/inline-editor.ts`（同时让 `AccountsPanel.ts` 保持在文件行数预算内）。
- **测试(开发体验)：SIGKILL 升级用例不再断言墙钟上界。** `durationMs` 是 spawn→exit 的跨度，在饱和的宿主上于一次完整覆盖率运行中读到 **16 分钟**，而升级本身是正确的。保留了下界（必须等过 3 秒窗口）与语义断言 `signal === 'SIGKILL'`；「是否永久挂住」由带回收的 race 守卫覆盖。

## 0.6.54 (2026-11-21)

### English

- **Fix(client): the rest of the DOM surfaces now speak the host language (fixes #153, part 2).** Part 1 localized the decision chips; this one covers the image chips and their toasts, the whole image lightbox (tooltips, button labels, loading and keyboard hints), the mermaid view-source toggle and parse warning, the compaction card title, and the question-card insert/recorded labels.
  - **New `src/client/i18n-bridge.ts`**: these modules are plain DOM enhancers, not React components, and several have no `ctx` of their own (the lightbox is opened by the scanner). They now read one translator bound once in `index.ts`, with `translateOr(key, englishFallback)` guaranteeing copy instead of a bare key when no locale service exists. `decisions.ts` was migrated onto it, deleting its private copy of the same fallback logic.
  - **`mermaid` keeps one Chinese literal on purpose**: `代码块` is DSH's own placeholder banner text, matched to DETECT "this banner carries no real language label". Translating it would break the detection.
  - **`compaction` no longer reads `document.documentElement.lang`**: that is DSH's page language, not this plugin's locale, and the two can disagree — the binding is the authority now.
- **Test(dx): hardened two timing guards in `test/proxy-keychain.test.ts`.** They measured machine load rather than the watchdog: a starved event loop on a busy host made a 5s guard fire before a 400ms timeout could settle, and one escalation test hung to the runner's 60s default. The guards are widened and now reap the child on overrun, while the assertions that bound the actual tick are unchanged.

### 中文

- **修复(客户端)：其余 DOM 界面也改用宿主语言（修复 #153 第二部分）。** 第一部分本地化了决策芯片；本次覆盖图片 chip 与其 toast、整个图片灯箱（tooltip、按钮文字、加载与键盘提示）、mermaid 的「查看源码」切换与解析失败警告、压缩卡片标题，以及问题卡片的填入/已记录文案。
  - **新增 `src/client/i18n-bridge.ts`**：这些模块是纯 DOM 增强器而非 React 组件，其中几个根本没有自己的 `ctx`（灯箱由 scanner 打开）。它们现在统一读取在 `index.ts` 一次性绑定的 translator，`translateOr(key, 英文兜底)` 保证没有 locale 服务时输出文案而不是裸 key。`decisions.ts` 已迁移过来，删掉了它自己那份重复的兜底逻辑。
  - **`mermaid` 刻意保留一处中文**：`代码块` 是 DSH 自己的占位 banner 文本，用来**识别**「该 banner 没有真实语言标签」。翻译它会破坏这段判断。
  - **`compaction` 不再读 `document.documentElement.lang`**：那是 DSH 的页面语言，不是本插件的 locale，两者可能不一致——现在以 locale 绑定为准。
- **测试(开发体验)：加固 `test/proxy-keychain.test.ts` 的两处时序守卫。** 它们实际在测机器负载而非看门狗：繁忙宿主上被饿死的事件循环会让 5 秒守卫早于 400ms 超时结算，另有一条升级用例会一直挂到 runner 的 60 秒默认超时。守卫已放宽，并在超时时主动回收子进程；约束真实 tick 的断言保持不变。

## 0.6.53 (2026-11-21)

### English

- **Feat(settings): the model list becomes a tick-list over the real selectable universe (merges PR #149, closes #131).** The "Model visibility" block was a deny-list of chips fed only by `agy models`, so a host without the CLI offered the 7 static fallback rows while the account pool already knew that account could run 23+ models — the picker looked broken.
  - **Ticking writes an allow-list.** `selectedModels` (`POST /config`, `DSH_AGY_SELECTED_MODELS`) is applied after `hiddenModels`, so a denied model stays denied (and its chip says why). An empty selection still means "no restriction", which keeps the shipped default byte-for-byte and makes unticking the last model unable to blank the picker.
  - **New pure module `src/domain/models/quota-catalog.ts`** folds `accounts[].quotas.<family>.models[]` into catalog entries (same effort-folding rules as the CLI list) and merges them into whatever `agy models` discovered — CLI order and naming stay authoritative, quota rows only contribute models the catalog never mentioned. `/status` scopes this to the active account (or the whole pool under `poolWideCatalog`) and echoes `selectedModels`; model resolution merges the same way so a quota-only model still resolves.
  - **Resolution is deliberately NOT filtered**: a session already running a model the user later untickes keeps resolving it — unticking must not break in-flight work. Only `listModels` (the picker) filters.
- Merge note: the PR's inline config validation was replaced by the unified `validateConfigValue()` that landed in v0.6.52, extended to cover `selectedModels`, and the maintainer-owned `CHANGELOG.md`/`package.json` were kept.

### 中文

- **特性(设置)：模型列表改为「真实可选集合」的勾选清单（合并 PR #149，关闭 #131）。** 原「模型可见性」是只由 `agy models` 供数的**拒绝清单**，于是没有 CLI 的宿主只列出 7 条静态兜底、而账号池其实知道该账号能跑 23+ 个模型——选择器看起来像坏了。
  - **勾选写入允许清单。** `selectedModels`（`POST /config`、`DSH_AGY_SELECTED_MODELS`）在 `hiddenModels` **之后**应用，因此被拒绝的模型仍然隐藏（chip 会说明原因）；空选择仍表示「无限制」，默认配置逐字节不变，也不会因为取消最后一个勾选而把选择器清空。
  - **新增纯模块 `src/domain/models/quota-catalog.ts`**：把 `accounts[].quotas.<family>.models[]` 折叠成目录条目（与 CLI 列表同一套 effort 折叠规则），再并入 `agy models` 的结果——CLI 的顺序与命名保持权威，配额行只贡献目录里从未出现的模型。`/status` 按活跃账号（或 `poolWideCatalog` 下的整池）限定范围并回显 `selectedModels`；模型解析同样合并，使「只有配额快照才知道」的模型仍可解析。
  - **解析刻意不做过滤**：用户后来取消勾选的模型，已在运行的会话仍能解析——取消勾选不得打断进行中的工作。只有 `listModels`（选择器）过滤。
- 合并说明：PR 内联的配置校验已替换为 v0.6.52 引入的统一 `validateConfigValue()` 并补充 `selectedModels`；维护者自有的 `CHANGELOG.md`/`package.json` 保持。

## 0.6.52 (2026-11-21)

### English

- **Fix(commands/goal & plan): align DSH `/goal`, `/plan`, and `/agy` bridges 1-to-1 with zero redundancy and strict idempotency.**
  - **DSH GoalService parity (`/agy goal`)**: `handleGoal` now delegates to DSH `ctx.goals` (`GoalService`) when present, adding `set` and `edit` subcommands, keeping `activation` (`armed`/`disarmed`), `goal/changed` broadcasts, and `roundsStarted` accurate, and turning repeated `pause`/`resume`/`complete`/`clear` calls into idempotent no-ops. Its fallback event-log path enforces DSH `goalProjectionDefinition` fold invariants (blocking illegal transitions like `complete -> pause` or empty `clear`), and `resolveSessionGoal()` no longer skips `edit` events.
  - **Plan mode & `exit_plan_mode` continuation**: `isPlanMode()` consults live session state (`ctx.planMode` / `plan/change`), `options.system` (`plan:policy`), and approved/rejected `exit_plan_mode` tool results; `classifyPlanToolContinuation()` only short-circuits on dismissal so approved plans execute outside `--mode plan` and keep-planning feedback re-runs cleanly; `buildChatPromptText()` preserves `agytc-bridge-*` tool results even on bound conversations; `buildPlanExitToolCallBlock()` ensures a leading `# ` heading and uses monotonic callIds excluded from `parseMirrorCallId()`.
  - **`EventMapper` & continuation safety**: `EventMapper` only synthesizes `update_goal` when `goalContext.goalId` is defined; `isSyntheticHarnessMessage()` recognizes `'plan-mode'` and `'<goal_blocked>'`; `hasFinishableEventFrom()` treats `CANCELED`/`CANCELLED` as terminal states.
- **Refactor(host/commands/routes): remove duplication and enforce idempotency across config, MCP bridge, session, pool, and image utilities.**
  - Deduplicated message-text helpers in `src/host/dsh-goal.ts` (reusing `prompt-text.ts`), MCP bridge registration via `registerBridgeMcpConfig()` / `teardownBridgeState()`, and session binding removal via `dropMostRecentBinding()` / `dropSessionBindings()`.
  - Made `setOverride()` disk writes, `copyArtifact()` (when `source === target`), `/agy remove-account` (`cleanupStaleAccounts?.()` + non-duplicated `notifyPicker`), `/agy effort`/`mode`/`workspace` (spaces preserved from `ctx.raw`), and `/config` `permissionMode` validation consistent and idempotent.
  - Fixed Windows drive/WSL path + `.bmp` extraction in `IMAGE_PATH_RE` (`src/features/image/prompt.ts`), unified Windows manual quota sweeps in `QuotaService.refreshAllQuotas(true)` through `sweepAccountsByEgress()` honoring `forceConcurrency`, and made `test/services.test.ts`'s mock `agy` stub cross-platform.

### 中文

- **修复(命令/Goal 与 Plan)：使 DSH `/goal`、`/plan` 与 `/agy` 桥接及状态机与 `agy` 一一对齐，零冗余且严格幂等。**
  - **对齐 DSH `GoalService`（`/agy goal`）**：优先委托给 DSH `ctx.goals`（`GoalService`），补全 `set` 与 `edit` 子命令，确保 `activation`（`armed`/`disarmed`）、`goal/changed` 事件和 `roundsStarted` 计数准确；重复执行 `pause`/`resume`/`complete`/`clear` 改为幂等空操作；事件日志回退路径严格遵循 DSH `goalProjectionDefinition` 折叠约束（阻止 `complete -> pause` 等非法跃迁）；修复 `resolveSessionGoal()` 跳过 `edit` 事件导致状态陈旧的 bug。
  - **Plan 模式与 `exit_plan_mode` 续接**：`isPlanMode()` 综合读取实时会话状态（`ctx.planMode` / `plan/change`）、`options.system`（`plan:policy`）及审批结果；`classifyPlanToolContinuation()` 仅在用户取消/驳回审查时短路结束，审批通过或带反馈继续规划时会继续驱动 `agy` 执行/修订，并在 `buildChatPromptText()` 中对已绑定会话保留 `agytc-bridge-*` 工具结果文本；`buildPlanExitToolCallBlock()` 自动补全 `# ` 标题前缀并使用不与镜像工具 ID 冲突的单调 `agytc-bridge-plan-*` ID。
  - **`EventMapper` 与续接一致性**：仅在 `goalContext.goalId` 明确存在时合成 `update_goal`；`isSyntheticHarnessMessage()` 补充识别 `'plan-mode'` 与 `'<goal_blocked>'`；`hasFinishableEventFrom()` 将 `CANCELED`/`CANCELLED` 识别为终止状态。
- **重构(宿主/命令/路由)：消除全项目冗余与非幂等问题，补齐校验与清理逻辑。**
  - 收敛 `dsh-goal.ts` 的消息文本提取（复用 `prompt-text.ts`）、`registerBridgeMcpConfig()` / `teardownBridgeState()` 的 MCP 配置幂等注册与清理，以及 `dropMostRecentBinding()` / `dropSessionBindings()`。
  - 修复 `setOverride()` 重复写盘、`copyArtifact()` 同路径复制、`/agy remove-account` 清理残留账号绑定与重复刷新选择器、`/agy effort`/`mode`/`workspace`（保留含空格路径）及 `/config` 的 `permissionMode` 校验。
  - 修复 `IMAGE_PATH_RE` 对 Windows 盘符路径及 `.bmp` 的匹配问题，统一 `QuotaService.refreshAllQuotas(true)` 在 Windows 下通过 `sweepAccountsByEgress()` 执行并尊重 `forceConcurrency`，并使 `test/services.test.ts` 的 mock `agy` 脚本跨平台兼容。

## 0.6.51 (2026-11-21)

### English

- **Fix(quota): a successful CLI refresh now clears the stale `quotaUnavailable` marker (fixes #151).** The CLI-first path returns as soon as it has families, before the REST/summary branch that owns `clearQuotaUnavailable`. A marker written while the summary endpoint was down therefore outlived the successful refresh: the panel kept showing "quota refresh failed · endpoint unreachable · data from 19:02" while the stored quotas advanced past 22:44. Fresh CLI data is authoritative for this account, so the marker is cleared on that path too.
- **Fix(client): the decision chips speak the host language (fixes #153, part 1).** `installDecisionChips()` injected hardcoded Simplified Chinese: the header, the button tooltips, and — worst of all — the text written into the composer, so an English-configured host received a Chinese prefix as its own prompt. The copy now goes through the plugin's `locale` binding with English fallbacks, and the four locales define `decision.quickFill` / `decision.insertTooltip` / `decision.insertPayload`. An existing test that asserted the Chinese payload was updated to assert the localized one.

### 中文

- **修复(额度)：CLI 刷新成功后清除陈旧的 `quotaUnavailable` 标记（修复 #151）。** CLI 优先路径拿到 families 就返回，早于拥有 `clearQuotaUnavailable` 的 REST/汇总分支。于是在汇总接口不可达期间写入的标记会比成功刷新活得更久：面板一直显示「配额刷新失败 · 接口不可达 · 数据停留在 19:02」，而存储的额度其实已推进到 22:44 之后。CLI 的新鲜数据对该账号是权威的，因此这条路径也要清除标记。
- **修复(客户端)：决策芯片改用宿主语言（修复 #153 第一部分）。** `installDecisionChips()` 硬编码了简体中文：标题、按钮 tooltip，以及**最糟的**——直接写进输入框的文本，导致英文配置的宿主把中文前缀当作自己的 prompt。文案现在走插件的 `locale` 绑定并带英文兜底，四个语言都新增 `decision.quickFill` / `decision.insertTooltip` / `decision.insertPayload`。一条原本断言中文 payload 的既有测试已改为断言本地化后的文本。

## 0.6.50 (2026-11-21)

### English

- **Fix(watchdog): a scheduled wake-up no longer releases the idle-grace exemption on its own status line (fixes #148).** When agy hands work to the background it asks the model for a short status update before it prints the idle line, so the sequence was: tool returns `state === 'RUNNING'` → `text`/`thinking` step → `root agent idle; waiting …`. `text`/`thinking` cleared the subagent exemption and `RUNNING` counted as a completed hand-off, so nothing held the exemption when the idle line finally arrived.
  - A `schedule` step that returns `RUNNING` is now tracked until it reports a terminal state, and that wait holds the exemption independently; a `text`/`thinking` step no longer cancels it (it still restores the normal idle *budget*, which is a different concern).
  - **`run_command` is deliberately excluded.** agy also uses it for daemons (dev servers, watchers) that never report back, and reclaiming those is exactly what #119 exists for — #124's test pins that. A backgrounded *build* is protected by agy's own count instead (`waiting for N background task(s)` with N > 0 disarms the reaper, shipped in v0.6.46/0.6.48), which needs no exemption and cannot resurrect the daemon case.
- **Fix(mcp-bridge): `/tools` now lists the caller's own tool surface (fixes #150).** The endpoint called `svc.schemas()` with no scope, so every tool registered inside a DSH preset (`present`, `todo_write`, `job_*`, `schedule_*`, `office_*`) was invisible to an allowlisted agy child even though `/call` could invoke it. The session→agent resolution that `/call` already performed is now a shared `resolveSessionAgent()` used by both endpoints, including the bare-sub-agent-key retry with the `session-` prefix.

### 中文

- **修复(watchdog)：定时唤醒不再因为自己的状态提示而解除 idle-grace 豁免（修复 #148）。** agy 把工作交给后台时，要求模型先发一句简短状态更新，然后才打印 idle 行，于是顺序是：工具返回 `state === 'RUNNING'` → `text`/`thinking` 步骤 → `root agent idle; waiting …`。而 `text`/`thinking` 会清掉子代理豁免，`RUNNING` 又被当作「已完成交接」，等 idle 行真正出现时已没有任何东西撑着豁免。
  - 返回 `RUNNING` 的 `schedule` 步骤现在被跟踪到它有终态为止，这个等待**独立**持有豁免；`text`/`thinking` 不再取消它（它仍然负责把空闲**预算**恢复正常，那是另一件事）。
  - **`run_command` 被刻意排除。** agy 也用它启动永不回报的守护进程（dev server、watcher），而回收这类进程正是 #119 存在的理由——#124 的测试锁定着这一点。而后台化的**构建**由 agy 自己的计数保护（`waiting for N background task(s)`，N > 0 时不武装收割器，v0.6.46/0.6.48 已发布），既不需要豁免，也不会把守护进程那一类放回来。
- **修复(mcp-bridge)：`/tools` 现在列出调用者自己的工具面（修复 #150）。** 该端点用无 scope 的 `svc.schemas()`，导致注册在 DSH preset 里的工具（`present`、`todo_write`、`job_*`、`schedule_*`、`office_*`）对已加入白名单的 agy 子进程完全不可见，尽管 `/call` 其实能调用它们。`/call` 原本就有的 session→agent 解析被提取为共用的 `resolveSessionAgent()`，两个端点都用它，包括「裸子会话 key 加 `session-` 前缀重试」的行为。

## 0.6.49 (2026-11-20)

### English

- **Fix(accounts/UI): one source of truth for quota admission, so the console never disagrees with the scheduler.** A Pro account at `0%` on the 5-hour window (e.g. `god`) was rotated out by `isQuotaBenched()` while every client surface still painted it eligible: the dot stayed green, no badge appeared, "Set as in use" was offered, and `/agy pool` printed `Ready`. Clicking it reported success and then silently retreated, because `setActiveAccount()` never consulted eligibility.
  - New `src/common/quota-bench.ts` holds the pure predicates (`is5hQuotaBenched`, `isWeeklyQuotaBenched`, `isQuotaBenched`, `accountHasActiveCooldown`, `accountHasQuotaBench`, `isAccountCriticalAuth`). `domain/accounts/selection.ts` re-exports them, so scheduling and rendering share one implementation instead of two drifting copies.
  - `AccountsPanel` now derives the dot, the `rate-limited` badge, the banner (with its clear action) and the visibility of "Set as in use" from those predicates; a quota-benched account is no longer advertised as usable. `VALIDATION_REQUIRED` / `TOS_VIOLATION` render as `Verification required` / `Suspended (ToS)` with the verification link, taken from `quotaUnavailable` when `authError` carries no URL.
  - `QuotaPanel` marks the 5-hour and weekly rows `· rate-limited` when they are what benched the account. `SessionStatus` includes quota benches in both the active-account and all-accounts-drained checks, so the header dot turns amber too.
  - `setActiveAccount()` validates with `isAccountEligible()`, so a rejected pin returns `false` up front instead of a false success. `/agy pool` reports `Quota-limited (auto-rotated until reset)` instead of `Ready`.
- **Fix(quota): the "data frozen at" stamp names the oldest frozen window.** `renderQuotaUnavailableNote` used `Math.max` across families, so a partial refresh that only touched `argon` dated the whole row to *now* (14:05) while the failing `google` snapshot was hours old (11:27). It now takes the oldest non-zero `updatedAt`, which is what "the data is stuck at" actually means.
- **Fix(quota): verification and ToS refusals quarantine the account immediately.** A `403` carrying `VALIDATION_REQUIRED` or `TOS_VIOLATION` recorded `quotaUnavailable` but left `authRequired` unset, so selection kept routing to an account Google had just refused. Both reasons now stamp `authRequired` (with the verification URL) and clear again once a later summary succeeds.
- Four locales updated (en/es/ptBR/zh). Regression suite added: `test/status-consistency.test.ts` (5 cases covering the benched-card render, the header dot, `setActiveAccount` agreement, the frozen-stamp choice, and the verification heals-on-success path).

### 中文

- **修复(账号/UI)：配额可用性判定收敛为单一真源，控制台不再与调度器打架。** 一个 5 小时额度 `0%` 的 Pro 账号（如 `god`）已被 `isQuotaBenched()` 轮转掉，但所有前端面仍把它画成可用：圆点还是绿的、没有任何标签、「设为当前使用」照常出现、`/agy pool` 也打印 `Ready`。点下去还会提示成功然后悄悄退回，因为 `setActiveAccount()` 从未校验可用性。
  - 新增 `src/common/quota-bench.ts` 承载纯谓词（`is5hQuotaBenched`、`isWeeklyQuotaBenched`、`isQuotaBenched`、`accountHasActiveCooldown`、`accountHasQuotaBench`、`isAccountCriticalAuth`）。`domain/accounts/selection.ts` 复用它并再导出，调度与渲染共用一份实现，而不是两份逐渐分叉的副本。
  - `AccountsPanel` 的圆点、`限流中` 标签、提示条（含清除动作）以及「设为当前使用」的可见性，全部由这些谓词推导；被配额限流的账号不再被宣称为可用。`VALIDATION_REQUIRED` / `TOS_VIOLATION` 显示为 `需安全验证` / `已封禁 (ToS)` 并附验证链接——当 `authError` 里没有 URL 时从 `quotaUnavailable` 取。
  - `QuotaPanel` 在 5 小时或周额度正是限流原因时，于对应行标注 `· 限流中`。`SessionStatus` 把配额限流也纳入「当前账号」与「全部账号耗尽」的判定，顶部圆点同步变琥珀色。
  - `setActiveAccount()` 改用 `isAccountEligible()` 校验，被拒绝的固定会当场返回 `false`，而不是假成功。`/agy pool` 输出 `Quota-limited (auto-rotated until reset)`，不再是 `Ready`。
- **修复(额度)：冻结时间戳改取最早冻结的那个窗口。** `renderQuotaUnavailableNote` 原先取各族的 `Math.max`，于是一次只刷新了 `argon` 的部分刷新会把整行标成「数据停留在」当下（14:05），而真正失败的 `google` 快照已经是几小时前（11:27）。现改取最早的非零 `updatedAt`——这才是「数据卡在什么时候」的本意。
- **修复(额度)：需验证与被封禁会被立即隔离。** 携带 `VALIDATION_REQUIRED` 或 `TOS_VIOLATION` 的 `403` 只记录了 `quotaUnavailable`，却没设 `authRequired`，于是选号仍在往 Google 刚拒绝过的账号上派活。现在这两种原因都会打上 `authRequired`（含验证链接），并在后续 summary 成功时自动解除。
- 四语言词条同步（en/es/ptBR/zh）。新增回归套件 `test/status-consistency.test.ts`（5 条用例，覆盖限流卡片渲染、顶部圆点、`setActiveAccount` 一致性、冻结时间戳选取，以及验证通过后自动恢复）。

## 0.6.48 (2026-11-20)

### English

- **Fix(idle-grace): three linked causes of `INVALID_OUTPUT: agy stream ended without a result event` (merges PR #147).** Follow-up to #144/#146, from a report that the failure could still replay three times within milliseconds on continuation retries:
  - **`waiting up to <duration> for N background task(s)`** is a second wording agy emits (e.g. `waiting up to 240m0s for 1 background task(s)`). `backgroundTasksFrom()` only matched `waiting for N`, so this variant returned `null` and the reaper was still armed for a positive count. The regex now accepts the optional `up to <duration>` segment.
  - **An empty error result no longer hides the recoverable reply.** On SIGTERM agy can flush `{ ok: false, response: '' }`; `hasResult` counted that envelope, so the `idleGraceTerminated` recovery was skipped while `EventMapper` ignored the empty result without finishing. The guard is now `hasConsumableResult` (ok, or non-empty response), so a usable reply or the explicit notice is always appended.
  - **A settled recording with no finishable event stops replaying.** When a continuation had no consumable result and no cuttable tool step after its resume point, every DSH retry re-drove the same dead recording (~20 ms each) until retries were exhausted. `hasFinishableEventFrom()` makes the adapter forget such a recording and spawn a fresh attempt instead. **This is the part that goes beyond what shipped in v0.6.47**, which only checked the result dimension — a recording cut mid-tool-step now resumes instead of re-running the work.
- Note: v0.6.47 independently landed the first two items and the `recording` helpers; this merge keeps that structure and takes the wider adapter predicate plus PR #147's regression suite (4 new tests, 347 lines).

### 中文

- **修复(idle-grace)：`INVALID_OUTPUT: agy stream ended without a result event` 的三条关联成因（合并 PR #147）。** 是 #144/#146 的后续，源于「该失败在续接重试时仍会在毫秒级重复三次」的报告：
  - **`waiting up to <duration> for N background task(s)`** 是 agy 的第二种措辞（例如 `waiting up to 240m0s for 1 background task(s)`）。`backgroundTasksFrom()` 只匹配 `waiting for N`，该变体返回 `null`，于是正数计数下收割器仍会被武装。正则现在接受可选的 `up to <duration>` 片段。
  - **空的错误 result 不再掩盖可恢复的回复。** SIGTERM 时 agy 可能刷出 `{ ok: false, response: '' }`；`hasResult` 把这个信封算作结果，导致 `idleGraceTerminated` 的恢复逻辑被跳过，而 `EventMapper` 又忽略空结果、不置 finished。判据改为 `hasConsumableResult`（ok 或非空 response），因此总会补上可用回复或明确提示。
  - **没有可完成事件的 settled recording 不再被重放。** 续接点在可消费 result 与可切割工具步骤之后都没有事件时，DSH 每次重试都会重驱同一份死 recording（每次约 20ms）直到重试耗尽。`hasFinishableEventFrom()` 让适配器遗忘这种 recording 并新起一次尝试。**这部分超出 v0.6.47 已发布的内容**——它只检查 result 维度；在工具步骤中途被切断的 recording 现在会续接，而不是重跑已有工作。
- 说明：v0.6.47 已独立落地前两项与 `recording` 辅助方法；本次合并保留其结构，吸收更宽的适配器判据与 PR #147 的回归测试（4 条新用例，347 行）。

## 0.6.47 (2026-11-20)

### English

- **Perf(translation): warm persistent `agy` worker pool + `low` default effort + zero-enrichment aux path.**
  - Added `TranslationWorkerPool` (`src/features/translation/worker.ts`) for POSIX hosts: keeps at most one warm `agy -p --output-format stream-json --input-format stream-json --mode plan` child (`cwd = tmpdir()`, no `--add-dir` / `--disable-slash-commands`) keyed by `${accountId}|${model}|${effort}`, with idle TTL (`5m`) and turn/char recycle (`8` turns / `32,000` chars). Subsequent translations skip the ~8–9s cold CLI startup and exit wait (~4–9s end-to-end vs ~20–40s before). Windows keeps `ctx.llm.stream` to preserve OS Credential Manager slot locking.
  - Changed default `translateEffort` from `medium` to `low` (plain-language rewriting does not benefit from extended chain-of-thought latency) and updated the four locale hints accordingly.
  - Auxiliary non-image runs (`isAux && !isImage`) now skip `SubagentTracker` and SQLite thought/tool-arg polling in `driveSpan`, and `startAttemptProcess` eagerly persists successful conversation bindings on `result` so rapid back-to-back bound calls never race child exit.
- **Fix(accounts/models): zero-redundancy per-account model lists, orchestrator model eligibility, and authoritative catalog attribution.**
  - Fixed false `lack model "gemini-pro-orchestrator-neon" in their catalog` rejections on Pro/Ultra accounts: Google's REST `fetchAvailableModels` breakdown never includes CLI-synthesized orchestrator slugs (`gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator-g1-pro`), so whenever an account's per-account `agy models` cache was absent or stale, `accountSupportsModel` vetoed it. `accountSupportsModel` now recognizes backing quota evidence (`gemini-4-neon` for `gemini-pro-orchestrator-neon`, Argon access for `gemini-pro-orchestrator-g1-pro`) and `baseModelSlug` strips `-xhigh` and `-tiered-*` suffixes; global `ModelCatalog.refresh()` now also attributes its result to the exact `probedAccount.id` it ran under, and the issue-#125 self-heal `refreshQuota` also warms undiscovered accounts.
  - Added `buildAccountModelRows()` (`src/common/account-models.ts`) and surfaced `status.accountModels` (keyed by account id) from each account's real `agy models` discovery; `status.catalog.count` now tracks the active account's actual supported model count.
  - Account cards render the deduplicated per-account list (with effort tags when applicable) instead of raw 30+ row REST quota dumps, filtering `-sonar`/`-image` noise, folding `-tiered`/effort suffixes in fallback mode, and leaving unknown quota percentages blank instead of fabricating `100%`.
  - `POST /plugins/agy-link/pool/refresh-quota` now passes `id` to `catalog.forceRefresh(id)` on single-account sync and triggers `catalog.warmAccounts()` on full sync.
- **Fix(credentials): guard macOS/Linux `systemHome` against stale Keychain/disk clobbering and disabled-primary fallback.**
  - When refreshing an OAuth token for `systemHome` (`acc_primary`) on macOS/Linux, `getValidAccessToken` re-verifies the live OS Keychain `refreshToken` before persisting and discards the response if the user switched accounts in `Antigravity.app` mid-flight; `persistRefreshedToken` also avoids creating a new disk token file under real `HOME` when none exists.
  - Global `ModelCatalog` discovery now strictly skips disabled/unhealthy `lastActiveAccountId` and `primaryAccountId` entries and refuses to fall back to unisolated real `HOME` when all pool accounts are disabled.
- **Fix(quota): distinguish `VALIDATION_REQUIRED` and `TOS_VIOLATION` from free-tier `403 PERMISSION_DENIED` refusals.**
  - `classifySummaryRefusal()` now checks `TOS_VIOLATION` and `VALIDATION_REQUIRED` BEFORE the generic `403 PERMISSION_DENIED` free-tier branch, preventing Pro/Ultra accounts that require Google web verification from being mislabeled as "free-tier · weekly quota only". Extracts Google's `validation_url` into `quotaUnavailable.actionUrl` and renders a red warning banner with a direct "Verify now" link in the console (all 4 locales).
- **Fix(adapter): eliminate `agy stream ended without a result event` crashes and dead 3x retry replays on idle-grace termination.**
  - When `agy 1.5+` catches `SIGTERM` from the idle-grace reaper, it can emit a bare `{ ok: false, response: '' }` error result before exiting — which `EventMapper` ignores while `rec.hasResult` became `true`, skipping synthetic reply recovery and settling `failureInfo = null` (causing `agy stream ended without a result event` followed by 3 identical dead-recording replays). `handleAttemptOutcome` now checks for a *consumable* result (`ok || response !== ''`) before skipping recovery, and `AgyAdapter` forgets a settled recording lacking any consumable result past the cursor on retry instead of re-driving it.
- **Fix(client): eliminate Antigravity console/menu scroll flicker.**
  - Static unreported (`—`) quota bars no longer run infinite `.agy-shimmer-track` GPU animations (shimmer runs only during active refresh), removed `contain: paint` / `transform: translateZ(0)` / `isolation: isolate` from `.agy-shimmer-track` and `transform` / `filter` from `.agy-btn:hover` / `.agy-card-hover`, and added ref-counted `acquireOverlaySuspend()` while `SettingsSection` is mounted so scrolling inside DSH's native Settings -> Antigravity view suspends background conversation scanners.

### 中文

- **性能(翻译)：常驻热进程池 + 默认 `low` 思考档 + 辅助通道免 SQLite 轮询。**
  - 在 macOS/Linux 新增常驻翻译进程池 `TranslationWorkerPool`（`src/features/translation/worker.ts`）：最多保留 1 个 `agy -p --output-format stream-json --input-format stream-json --mode plan`（`cwd = tmpdir()`，不传 `--add-dir` 与 `--disable-slash-commands`），按 `${accountId}|${model}|${effort}` 复用，空闲 `5m` 或累计 `8` 轮 / `32,000` 字符自动回收；后续翻译免除约 8–9 秒 CLI 冷启动与退出等待（端到端降至约 4–9 秒）。Windows 维持 `ctx.llm.stream` 以遵守系统凭据槽互斥锁。
  - 默认 `translateEffort` 由 `medium` 调整为 `low`（口语化「译成人话」无需冗长思维链），同步更新四语言提示文案。
  - 非生图辅助调用（`isAux && !isImage`）跳过 `SubagentTracker` 与 `driveSpan` 的 SQLite 思考/工具参数重试轮询，并在 `result` 成功事件到达时即刻落盘会话绑定，避免连续调用与子进程退出竞态。
- **修复(账号/模型列表与选号)：单账号模型展示 0 冗余、修复编排模型误判不可用及全局发现目录归属。**
  - 修复 Pro/Ultra 账号偶发误报 `lack model "gemini-pro-orchestrator-neon" in their catalog`：Google REST 配额接口（`fetchAvailableModels`）不会返回 CLI 虚拟编排模型（`gemini-pro-orchestrator-neon`、`gemini-pro-orchestrator-g1-pro`），导致账号尚未预热单账号 `agy models` 目录（如刚重启或刚加号）或缓存陈旧时被 `accountSupportsModel` 误拒。现支持分别通过 `gemini-4-neon` 配额与 Argon 权限证据识别编排模型，`baseModelSlug` 同步兼容 `-xhigh` 与 `-tiered-*` 后缀；全局 `ModelCatalog.refresh()` 成功时同步写入实际被探测的 `probedAccount.id` 账号目录，选号自愈 `refreshQuota` 亦补齐 `warmAccounts()`。
  - 新增纯投影模块 `buildAccountModelRows()`（`src/common/account-models.ts`），并在 `/plugins/agy-link/status` 返回分账号发现目录 `accountModels`；`catalog.count` 同步对齐当前活跃账号真实可用模型数。
  - 账号卡片展开列表不再直接平铺原始 REST 配额里的 30+ 冗余行，而是优先展示该账号自身 `agy models` 发现的去重模型与档位，回退时自动折叠 `-tiered`/档位后缀、过滤 `-sonar`/`-image` 内部项、按名称去重，且未知余量留空不伪造 `100%`。
  - `POST /plugins/agy-link/pool/refresh-quota` 单账号刷新时显式传 `catalog.forceRefresh(id)`，全量刷新时同步触发 `catalog.warmAccounts()`。
- **修复(凭据隔离)：加固 macOS/Linux `systemHome` 防切号踩踏与禁用主账号回退防护。**
  - 非 Windows 下刷新 `systemHome`（`acc_primary`）OAuth token 落盘前，再次校验实时系统钥匙串 `refreshToken` 未切换；若刷新途中用户在 `Antigravity.app` 切号则丢弃旧响应，且当真实 `HOME` 下原本无磁盘 token 文件时不新建残片。
  - `ModelCatalog` 全局发现回退严格跳过已停用或异常的 `lastActiveAccountId` / `primaryAccountId`，池内全部账号禁用时拒绝回退真实 `HOME` 触发无隔离探测。
- **修复(额度提示)：区分 `VALIDATION_REQUIRED` / `TOS_VIOLATION` 与免费账号 `403 PERMISSION_DENIED`。**
  - `classifySummaryRefusal()` 现优先识别 `TOS_VIOLATION` 与 `VALIDATION_REQUIRED`，不再把需要 Google 网页验证的 Pro/Ultra 账号误报为「免费账号 · 仅限周配额」；并从 403 响应提取 `validation_url` 存入 `quotaUnavailable.actionUrl`，在控制台以红色提示条直接给出「前往验证」链接（四语言）。
- **修复(运行稳定性)：消除 `agy stream ended without a result event` 偶发失败与 3 次无效重放。**
  - `agy 1.5+` 收到空闲收割 `SIGTERM` 时可能先吐出一个空的 `{ ok: false, response: '' }` 结果信封：`EventMapper` 会忽略该空错误，但原先 `rec.hasResult` 已为 `true` 导致跳过 SQLite 末条回复恢复并落入 `failureInfo = null`，进而触发 `agy stream ended without a result event` 且重试时 3 次重放同一条死记录。现改为判断是否存在可消费结果（`ok || response !== ''`），且续接命中无结果的已结束记录时主动忘记旧记录重新恢复。
- **修复(客户端)：根治滚动 Antigravity 控制台/设置菜单闪屏。**
  - 静态未上报（`—`）的配额条不再常驻无限 `.agy-shimmer-track` 动画（仅真正刷新中显示），移除 `.agy-shimmer-track` 的 `contain: paint` / `transform: translateZ(0)` / `isolation: isolate` 及 `.agy-btn:hover` / `.agy-card-hover` 的 `transform` / `filter` 合成层抖动，并为原生设置页挂载的 `SettingsSection` 增加引用计数 `acquireOverlaySuspend()` 暂停后台会话 DOM 扫描器。

## 0.6.46 (2026-11-20)

### English

- **Fix(idle-grace): a turn waiting on its own background work is no longer reaped (fixes #144, merges PR #146).** agy prints `root agent idle; waiting for N background task(s)` while it finishes a build, integration test or Docker job it launched. The reaper that guards against genuinely orphaned waits gave that line a **hard-coded 5 seconds** and then SIGTERM'd the whole tree, so healthy turns died mid-flight and surfaced as `agy stream ended without a result event` (`INVALID_OUTPUT`, retried three times with the same outcome). Two independent problems, both fixed:
  - **The grace is configurable**: `idleGraceMinutes` / `DSH_AGY_IDLE_GRACE_MINUTES`, default **10 minutes** (deliberately below the normal generation idle budget so a real orphan is still reclaimed). `0` disables the reaper entirely, leaving the activity watchdog and `maxTurnMinutes` to bound the turn.
  - **The reaper stays suspended while any tool step is open**, not just the subagent hand-offs from #124 — a `run_command` build is exactly the same situation. It re-arms when the last step completes.
  - **The count agy prints is now authoritative** (maintainer follow-up on top of the PR): `N > 0` means agy knows work is still running, so the reaper is not armed at all — no grace length makes killing it correct. Only `N = 0` (or a line without a count) takes the grace path, which keeps the conservative behaviour for older builds and chunk boundaries. The parsing lives in `src/runtime/agy/idle-line.ts`.
- Two existing tests encoded the old assumption (reap even with one pending task) and were split into "0 pending → reaped after grace" and "N pending → never reaped".

### 中文

- **修复(idle-grace)：等待自身后台任务的轮次不再被收割（修复 #144，合并 PR #146）。** agy 在等待自己派发的构建、集成测试或 Docker 任务时会打印 `root agent idle; waiting for N background task(s)`。负责回收真正僵尸等待的收割器给这一行**硬编码 5 秒**，随后 SIGTERM 整棵进程树，于是健康轮次被杀在半路，表现为 `agy stream ended without a result event`（`INVALID_OUTPUT`，退避重试三次仍是同一结局）。两个独立问题都已修复：
  - **宽限期可配置**：`idleGraceMinutes` / `DSH_AGY_IDLE_GRACE_MINUTES`，默认 **10 分钟**（刻意低于普通生成的空闲预算，真正被遗弃的任务仍会被回收）。`0` 彻底关闭收割器，由活动看门狗与 `maxTurnMinutes` 兜底。
  - **任意未完成的工具步骤期间收割器挂起**，不再只限 #124 的子代理交接——`run_command` 启动的构建是同一情形；最后一步完成后重新武装。
  - **agy 自己打印的任务数现在具有权威性**（维护者在 PR 基础上补充）：`N > 0` 表示 agy 明确知道还有工作未完成，此时**完全不武装**收割器——任何宽限期长度都不足以让终止变得正确。只有 `N = 0`（或该行没有数字）才走宽限期路径，从而为旧版本与分块边界保留保守行为。解析逻辑位于 `src/runtime/agy/idle-line.ts`。
- 两条既有测试固化了「即使有一个待完成任务也要收割」的旧假设，现拆为「0 个待完成 → 宽限期后收割」与「N 个待完成 → 永不收割」。

## 0.6.45 (2026-11-20)

### English

- **Fix(quota): the free-tier verdict is decided by the API status, so the branch is no longer dead code (fixes #142).** The refusal classifier checked the `license` phrase before `PERMISSION_DENIED`, and a real 403 can carry **both** — so the free-tier branch added in v0.6.42 never ran and those accounts stayed on the 6h licence window instead of the 7-day free-tier one. `PERMISSION_DENIED` (the structured API-level detail) now wins, and a licence phrase **without** it still yields `no_license`, so both branches stay reachable and are pinned by tests.
- **Fix(client): a file link actually opens in the right Sidebar preview (fixes #141).** `canPreviewFiles()` probed `sidebarRightTabs.get()` with the tab **type id**, but that method is keyed by tab **kind** (`'text'`), so the probe always returned `undefined` and every click fell through to the OS opener. It now looks the id up in `entries()` and falls back to `get('text')` while confirming the returned id, so an unrelated text tab is never mistaken for the preview. `normalizeLocalPath()` also percent-decodes now (after the `?#` split, before separator normalization), so an encoded href (`Bio%20Fuel%20Cell`, `%5C`) matches the session cwd instead of being re-encoded into a path that does not exist.
- Two existing client tests encoded the *wrong* registry contract (mocking `get()` by id); they now mock the real one, which is what let this bug pass CI.

### 中文

- **修复(额度)：免费档判定改由 API 状态决定，分支不再不可达（修复 #142）。** 拒绝分类器先匹配 `license` 字样再匹配 `PERMISSION_DENIED`，而真实 403 **两者并存**——于是 v0.6.42 新增的免费档分支从未执行，这类账号仍停留在 6 小时许可窗口而非 7 天免费档窗口。现在结构化的 `PERMISSION_DENIED` 优先；**仅含** license 字样而无该状态时仍判 `no_license`，两个分支都保持可达并有测试锁定。
- **修复(客户端)：文件链接终于进右侧边栏预览（修复 #141）。** `canPreviewFiles()` 用标签**类型 id** 去查 `sidebarRightTabs.get()`，但该方法以标签 **kind**（`'text'`）为键，探测恒为 `undefined`，每次点击都落到系统程序。现在先在 `entries()` 里按 id 查，回退到 `get('text')` 时再核对返回值的 id，避免把别的 text 标签误认成预览。`normalizeLocalPath()` 也补上百分号解码（在 `?#` 拆分之后、分隔符归一之前），因此被编码的 href（`Bio%20Fuel%20Cell`、`%5C`）能与会话 cwd 对上，而不是被二次编码成不存在的路径。
- 两个既有客户端测试固化的正是**错误的**注册表契约（把 `get()` 当 id 查询用），现已改为真实契约——这正是该 bug 能通过 CI 的原因。

## 0.6.44 (2026-11-20)

### English

- **Fix(mcp-bridge): enabling the MCP bridge on the desktop build no longer steals window focus (fixes #140).** The generated `mcp_config.json` entry used `command: process.execPath`, which on the DSH desktop build is the **Electron** binary — so every time Antigravity spawned our stdio bridge it started a second Electron instance, and that window pulled focus back to DSH on each tool call. When the host really is Electron, the entry now carries `ELECTRON_RUN_AS_NODE=1`, which makes the same binary run as a plain Node process; a normal Node host gets no extra variable. The entry is built by a new `mcpServerEntry()` so the behaviour is unit-testable without spawning anything.

### 中文

- **修复(mcp-bridge)：桌面端开启 MCP bridge 后不再抢走窗口焦点（修复 #140）。** 生成的 `mcp_config.json` 用 `command: process.execPath`，而在 DSH 桌面构建里那就是 **Electron** 可执行文件——于是 Antigravity 每次拉起我们的 stdio bridge 都会启动第二个 Electron 实例，其窗口在每次工具调用时把焦点抢回 DSH。现在检测到宿主确实是 Electron 时，条目会带上 `ELECTRON_RUN_AS_NODE=1`，让同一个二进制以纯 Node 模式运行；普通 Node 宿主不会多出这个变量。条目由新的 `mcpServerEntry()` 构建，因此无需真实 spawn 即可单元测试。

## 0.6.43 (2026-11-20)

### English

- **Fix(host): workspace files no longer 403 on every `/open` and `/media` request (fixes #139).** `activeCwds()` asserted a `values()` method on DSH's session service and guarded it with `typeof … === 'function'`; the real store exposes `list()`/`get(id)`, so the guard was always false and the function always returned `[]`. Every session workspace therefore fell outside the allowed roots and any file link inside it was refused with "path outside allowed workspace roots". It now reads `list()` (falling back to `values()` for hosts that publish that shape) and de-duplicates cwds; a throwing/unusable service still degrades to empty.
- **Fix(adapter): a DSH context message no longer looks like a user steer (fixes #138).** `detectContinuation()` only skipped trailing `source.kind === 'plugin' && form === 'snapshot'`, but DSH 0.2.2 producers each use their own kind (`time-context`, `agent-instructions`, `plugin:<name>` — dsh-llm has no catch-all `plugin` kind). Any of them after a tool result made the adapter treat the continuation as a fresh user request: it aborted the live agy run, injected "the previous turn was interrupted … respond only to the newest request", and the in-progress work was dropped. The scan now skips exactly what `isSyntheticHarnessMessage()` classifies as harness-injected (that predicate gained `agent-instructions` and the `plugin:<name>` family), while a real typed message — and any unknown boundary — still ends the scan as before.

### 中文

- **修复(host)：工作区文件不再在每次 `/open` 与 `/media` 请求上 403（修复 #139）。** `activeCwds()` 对 DSH 会话服务断言了 `values()` 并用 `typeof … === 'function'` 守卫；而真实的 store 只暴露 `list()` / `get(id)`，于是守卫恒为 false、函数永远返回 `[]`。所有会话工作区因此落在白名单之外，工作区内的文件链接一律被拒并报 "path outside allowed workspace roots"。现在读取 `list()`（对只提供 `values()` 的宿主回退），并去重 cwd；抛错时仍降级为空。
- **修复(adapter)：DSH 的上下文消息不再被误判为用户插话（修复 #138）。** `detectContinuation()` 原先只跳过末尾 `source.kind === 'plugin' && form === 'snapshot'`，但 DSH 0.2.2 的各个生产者各有自己的 kind（`time-context`、`agent-instructions`、`plugin:<name>`——dsh-llm 并没有统一的 `plugin` kind）。工具结果之后只要出现其中之一，适配器就会把续接当成新的用户请求：中止正在运行的 agy run、注入「上一轮被中断…只回应最新请求」，进行中的工作被放弃。现在扫描只跳过 `isSyntheticHarnessMessage()` 认定为宿主注入的消息（该判定新增 `agent-instructions` 与 `plugin:<name>` 家族），真实用户文本与任何未知边界仍会像以前一样终止扫描。

## 0.6.42 (2026-11-20)

### English

- **Fix(quota): a free-tier account's refused summary is suppressed instead of retried every hour (fixes #137).** A Google account without a paid Antigravity subscription has no 5h window, so `retrieveUserQuotaSummary` answers `403 PERMISSION_DENIED` — without any "licence" wording. `classifySummaryRefusal()` therefore classified it as a generic `http` failure, `quotaUnavailable` recorded it as `partial`/`unreachable`, and `quotaSummarySuppressed()` only honours `no_license`: the hourly background poll kept repeating the same 403 forever. There is now a distinct **`no_summary_access`** verdict (403 + `PERMISSION_DENIED`), recorded with a **7-day** retry window aligned to the weekly quota cycle (an unlicensed account keeps its 6h window, since a fresh licence can arrive at any time).
- **The two kinds of suppression are now separate**, which matters because they have different scope: `quotaSummarySuppressed()` skips only the summary call (the pipeline still refreshes `fetchAvailableModels` / user quota), while the new `accountPollSuppressed()` decides whether an account leaves the background poll entirely — and only a licence-less account does. Folding the free-tier case into `no_license` would have frozen its model list, so it keeps polling and merely stops hammering the refused endpoint. The console now says "free-tier account · weekly quota only" instead of a generic refresh failure (four locales).

### 中文

- **修复(额度)：免费账号被拒绝的汇总请求改为压制，而不再每小时重试（修复 #137）。** 未购买 Antigravity 付费订阅的 Google 账号没有 5 小时窗口，`retrieveUserQuotaSummary` 直接返回 `403 PERMISSION_DENIED`——正文不含任何 `licence` 字样。因此 `classifySummaryRefusal()` 把它归为通用 `http` 失败，`quotaUnavailable` 记成 `partial`/`unreachable`，而 `quotaSummarySuppressed()` 只认 `no_license`：后台每小时轮询就一直重复同一个 403。现在新增独立的 **`no_summary_access`** 判定（403 + `PERMISSION_DENIED`），并按**7 天**（对齐周配额周期）压制；无许可账号仍保持 6 小时窗口，以便新许可随时恢复。
- **两类压制现在拆开**，因为作用域不同：`quotaSummarySuppressed()` 只跳过汇总请求（管道仍刷新 `fetchAvailableModels` / 用户额度），新增的 `accountPollSuppressed()` 才决定账号是否完全退出后台轮询——只有「无许可」账号如此。若把免费账号并进 `no_license`，会连带冻结它的模型列表，所以它继续参与轮询、只是不再打那个必然被拒的端点。控制台文案改为「免费账号 · 仅限周配额」，不再是通用的刷新失败（四语言）。

## 0.6.41 (2026-11-19)

### English

- **Fix(regression from v0.6.27): plan mode is decided from the current turn, not from history (fixes #136).** `isPlanMode()` scanned **every** message backwards, so once a session's history contained `"You are in plan mode"` — in source code the user read, in tool output, or in a planning turn that had already exited — every later turn was forced to `--mode plan`. With `permissionMode: skip` that flipped the run back to `request-review`, denied every `run_command` / outside-workspace `read_file`, and ended with DSH rejecting the synthesized `exit_plan_mode` (`only available in plan mode`); the session was unrecoverable without starting a new one. `isPlanMode()` now reads **only the last message**, and only when it is a `user`/`system` turn. Two further guards: the presence of `exit_plan_mode` in the tool list is no longer treated as proof of plan mode (current DSH ships it in standard mode too), and a `exit_plan_mode is only available in plan mode` rejection is decisive evidence that the session is NOT planning, so a false positive can self-correct instead of locking the session. Regression tests cover history-in-tool-output, a genuine current-turn instruction, and the rejection signal, plus an adapter-level check that `--dangerously-skip-permissions` survives a historical mention.

### 中文

- **修复(v0.6.27 引入的回归)：plan 模式只看当前轮，不再扫历史（修复 #136）。** `isPlanMode()` 原先**从后往前扫描全部消息**，只要会话历史里出现过 `"You are in plan mode"`——用户读过的源码、工具输出、或一次已经退出的规划轮——之后每一轮都会被强制 `--mode plan`。在 `permissionMode: skip` 下，这会退回 `request-review`、拒绝所有 `run_command` 与工作区外 `read_file`，并在回合结束时报 `exit_plan_mode is only available in plan mode`；会话无法恢复，只能新开。现在 `isPlanMode()` **只读最后一条消息**，且要求其角色为 `user`/`system`。另加两道保险：工具列表里出现 `exit_plan_mode` 不再被当作 plan 模式的证据（当前 DSH 标准模式也会下发该工具）；出现 `exit_plan_mode is only available in plan mode` 的拒绝即判定为非 plan，使误判能自我纠正而不是永久锁死。回归测试覆盖「历史工具输出误命中」「当前轮真实指令」「拒绝信号」三种情形，并补一条 adapter 级验证：历史提及不得抹掉 `--dangerously-skip-permissions`。

## 0.6.40 (2026-11-19)

### English

- **Improve(diagnostics): `AGY_NOT_INSTALLED` now says where agy was searched and how to point at it (merges PR #133).** The error used to read only "install it via …", which says "not installed" — but the more common case is the CLI being installed while a GUI-launched host inherits a different `PATH`. `resolveAgyBin()`'s probe list was computed and then discarded; it is now preserved. `agyBinCandidates()` splits the collection out, `agyBinDiagnostics()` adds the configured `agyBin` and the per-platform install hint, and `agyNotInstalledMessage()` reports the probed locations, both documented overrides (`agyBin` config / `DSH_AGY_BIN`) and a `/agy doctor` pointer. The header badge uses the same text, and `/agy doctor` lists every probed path under `agy lookup`. `resolveAgyBin()` keeps its signature and behaviour; 9 new tests. Thanks to @angel12538.
- **Test:** the PATH-probe case now injects its own `PATH` instead of assuming the host has a `nodejs` directory, so it passes on any machine.

### 中文

- **改进(诊断)：`AGY_NOT_INSTALLED` 现在会说明搜索过哪些位置、以及如何指向二进制（合并 PR #133）。** 此前错误文案只有「install it via …」，读起来就是「没装」——但更常见的情况是 CLI 已安装，只是 GUI 启动的宿主继承了不同的 `PATH`。`resolveAgyBin()` 原本算完探测列表就丢弃，现在保留下来：`agyBinCandidates()` 拆出候选收集，`agyBinDiagnostics()` 补充已配置的 `agyBin` 与各平台安装提示，`agyNotInstalledMessage()` 输出探测位置、两种已文档化的覆盖方式（`agyBin` 配置 / `DSH_AGY_BIN`）以及 `/agy doctor` 指路。头部徽标复用同一文案，`/agy doctor` 在 `agy lookup` 段列出每个探测路径。`resolveAgyBin()` 签名与行为不变；新增 9 条测试。感谢 @angel12538。
- **测试**：PATH 探测用例改为注入自定义 `PATH`，不再假设宿主存在 `nodejs` 目录，因此任何机器都能通过。

## 0.6.39 (2026-11-19)

### English

- **Fix(quota): a manual pool refresh no longer freezes one account for days or takes a minute (reported live: "the first one refreshed, the second is just stuck, and every refresh is far too slow").** Two independent causes, both fixed:
  - **Stuck row.** An account whose `retrieveUserQuotaSummary` was refused (`403 You do not have a valid license of this product`, with `ECONNRESET` on the daily endpoint) produced no authoritative snapshot — and `buildFamilyQuotas` deliberately keeps the previous complete value, so the card kept rendering yesterday's percentages with **no error anywhere** (three `catch` layers swallowed it and the route had already answered `ok`). The pipeline now records `quotaUnavailable = { reason, since, retryAfter, detail }` on the account (`no_license` / `auth` / `unreachable` / `partial`), the console renders "Quota refresh failed · <reason> · figures last updated <time>", and an authoritative snapshot clears the marker. A `no_license` account also leaves the hourly background sweep for `QUOTA_LICENSE_RETRY_MS` (6h) and skips the doomed summary call entirely, while an explicit click still probes (so a renewed licence recovers immediately).
  - **Slow.** `daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary` resets the connection for every account on this machine (measured 5.3-8.4s) while the sandbox endpoint answers, and every quota call walked the fixed endpoint list from that dead end first — on every account, every refresh, including the background sweep. A per-operation endpoint health memory (`QUOTA_ENDPOINT_DOWN_MS` 10min) now tries recently-failed endpoints last (never skipping them; a total outage still probes), and a user-initiated sweep may run 2 same-egress accounts in parallel with the existing 400-850ms start jitter (`sweep.ts`); the unattended sweep stays strictly serial. One five-account pool that measured ~55s now finishes its per-account work in roughly the time of two cascades.
- **Fix(ui): refresh progress is real, and a duplicate click says so.** `/status` now exposes `quotaRefreshing` (the host's in-flight account ids) and account cards render "syncing" from it instead of from the click that cleared the moment the route answered; `/pool/refresh-quota` returns `alreadyRunning: true` when the same key is still in flight, so the console says "a refresh is already running" instead of a false "started".

### 中文

- **修复(额度)：手动刷新账号池不再让某个号「永远卡住」，也不再慢到一分钟（现场反馈：第一个刷出来了、第二个一直卡着、每个都慢得离谱）。** 两个独立根因，都已修复：
  - **卡住**。某账号的 `retrieveUserQuotaSummary` 被拒（`403 You do not have a valid license of this product`，daily 端点还 `ECONNRESET`），拿不到权威快照；而 `buildFamilyQuotas` 的设计是**保留上一份完整数据**（防止部分回退数据覆盖好数据），于是卡片一直渲染前一天的百分比，**任何地方都没有报错**（三层 `catch` 全吞、路由还提前回了 `ok`）。现在管线把 `quotaUnavailable = { reason, since, retryAfter, detail }` 写到账号上（`no_license` / `auth` / `unreachable` / `partial`），控制台渲染「配额刷新失败 · 原因 · 数据停留在 <时间>」，拿到权威快照即清除标记。`no_license` 账号同时退出每小时后台轮询 `QUOTA_LICENSE_RETRY_MS`（6 小时）并跳过注定失败的摘要请求；**用户手动点击仍然必探**（续费后可立即恢复）。
  - **慢**。`daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary` 对本机每个账号都重置连接（实测 5.3~8.4 秒），而 sandbox 端点正常，但每次配额调用都从这条死端点起步——每个账号、每次刷新、包括后台轮询。新增按「操作|端点」的失败记忆（`QUOTA_ENDPOINT_DOWN_MS` 10 分钟），把刚失败的端点排到最后（**绝不跳过**，全部失败时仍按原序探测）；用户手动全池刷新允许**同一出口内 2 个账号并发**并保留原有 `400~850ms` 起点抖动（`sweep.ts`），后台轮询仍严格串行。实测 5 号同出口的池子从约 55 秒降到约两个级联的时间。
- **修复(UI)：刷新进度是真的，重复点击也有话讲。** `/status` 新增 `quotaRefreshing`（宿主在途的账号 id），账号卡据此渲染「同步中」，不再依赖「点击后立刻清空」的客户端状态；`/pool/refresh-quota` 在同 key 仍在途时返回 `alreadyRunning: true`，控制台提示「正在刷新中」而不是谎报「已开始刷新」。

## 0.6.38 (2026-11-19)

### English

- **Fix(host): a missing OS opener no longer kills the DSH process (fixes #129, merges PR #132).** `executeOpenInSystem()` called `spawn('xdg-open', …)` with no `error` listener. A missing (ENOENT) or non-executable (EACCES) opener is reported **asynchronously**, so the surrounding try/catch never saw it and Node raised an `uncaughtException` — on a headless Linux host every "open in app" click exited the server (systemd restarted it four times). New `spawnDetachedOpener()` attaches the listener before the first tick on every platform branch, so a launch failure is contained instead of fatal; a synchronous throw still reports `{ ok: false, error }`. On headless hosts the click is now a silent no-op rather than a crash — an explicit "no desktop session" message would need a logger in the route, tracked but not bundled here.
- **Fix(quota): a shared Gemini pool is no longer misfiled as a dedicated Argon pool (fixes #130, merges PR #131).** Since agy 1.5.12 the plain `Gemini Models` group describes itself as "Models within this group: Gemini 4 Neon, … Gemini 4 Argon, …", and both `summaryHasArgonGroup()` and the summary→family mapping treated any `description` containing "argon" as proof of a dedicated pool. The shared pool was then written to the `argon` family, `google` lost its weekly numbers, a phantom `Argon` row appeared, and `noteDedicatedGroup('argon')` skewed selection and cooldown release. Dedicated-pool detection now accepts only the **group display name** or a **bucket id/name** containing "argon"; description-only mentions are ignored, while real Argon groups (`Gemini 4 Argon`, `argon-weekly`) are still recognised and the folded-into-Gemini case is unchanged.

### 中文

- **修复(host)：缺失的系统打开器不再杀死 DSH 进程（修复 #129，合并 PR #132）。** `executeOpenInSystem()` 直接 `spawn('xdg-open', …)` 且没有 `error` 监听。可执行文件缺失（ENOENT）或不可执行（EACCES）是**异步**通过 `error` 事件上报的，外层 try/catch 捕获不到，Node 于是抛 `uncaughtException`——在 headless Linux 上每次点「打开」都会让服务退出（systemd 连着重启了四次）。新增 `spawnDetachedOpener()`，在所有平台分支的第一个 tick 之前挂好监听，启动失败被收敛而不是致命；同步抛错仍返回 `{ ok: false, error }`。headless 主机上现在表现为静默无操作而非崩溃；若要在 UI 上明确提示「没有桌面会话」，需要路由层具备 logger，已记录但不在本次捆绑。
- **修复(额度)：共享 Gemini 池不再被误判为独立 Argon 池（修复 #130，合并 PR #131）。** agy 1.5.12 起普通 `Gemini Models` 组的 description 会枚举成员（「Models within this group: Gemini 4 Neon, … Gemini 4 Argon, …」），而 `summaryHasArgonGroup()` 与 summary→family 映射都把「description 含 argon」当作独立池证据。结果共享池被写进 `argon` 族、`google` 丢掉 weekly 数字、面板多出假的 `Argon` 行，`noteDedicatedGroup('argon')` 还会影响选号与 cooldown 释放。现在独立池只由**组 displayName** 或 **bucket id/name** 含 "argon" 认定；description-only 的提及被忽略，真实 Argon 组（`Gemini 4 Argon`、`argon-weekly`）仍能识别，「Argon 已并入 Gemini」的折叠场景行为不变。

## 0.6.37 (2026-11-19)

### English

- **Test coverage hardening on the turn-ending and boot-hygiene paths (no behaviour change).** The branch gate sat at 80.16%, leaving almost no margin for the next change. Added edge-case coverage for the idle-grace reply recovery (torn JSON rows, non-object rows, a directory where the transcript should be, an empty file) and for boot credential hygiene (an isolated pool home with no token file is quarantined and logged; a home whose credential came back has the quarantine lifted; system-home and dir-less accounts are never touched). `boot-hygiene.ts` branch coverage 45.8% → 73.9% (lines 68% → 80%), `idle-grace-reply.ts` 96/71 → 100/88, and the suite is now 1167 tests with the branch gate at 80.25%.

### 中文

- **收尾路径与启动期凭据卫生的测试覆盖加固（无行为变化）。** 分支门禁此前仅 80.16%，几乎没给下一次改动留余量。为 idle 回收的答复恢复补了边界用例（截断的 JSON 行、非对象行、transcript 位置被目录占用、空文件），并为启动期凭据卫生补了三条（隔离账号缺 token 文件时被隔离并记录；凭据回填后解除隔离；system-home 与无 dir 账号绝不触碰）。`boot-hygiene.ts` 分支 45.8% → 73.9%（行 68% → 80%），`idle-grace-reply.ts` 96/71 → 100/88，全量 1167 项、分支门禁提升到 80.25%。

## 0.6.36 (2026-11-19)

### English

- **Fix: an idle-reaped turn no longer loses its final answer (fixes #128 bug 2, addresses #127).** When the 5s idle reaper ended a turn whose final `PLANNER_RESPONSE` was already written to agy's `transcript.jsonl` but had not been flushed to stdout, the synthesized result carried `response: ''` — DSH then rendered a clean "completed" turn with **no reply bubble**, which reads as success for work that was never confirmed. `recoverFinalReply()` now reads a bounded (≤256 KiB) tail of `<brainDir>/.system_generated/logs/transcript.jsonl` and returns the last `PLANNER_RESPONSE` **after the final `USER_INPUT`** whose `content` is non-empty and which carries no pending `tool_calls`; the synthesized result uses it. When nothing can be recovered, a bilingual notice states the background wait ended without a confirmed outcome and that some steps may have run — the turn still finishes cleanly, and turns that already produced an answer are untouched.
- **Already fixed upstream, verified:** #128 bug 1 (historical subagent banners replayed on `--conversation` resume) is covered by v0.6.35's `SubagentTracker` baseline (`resumed` + `baselineExisting()`), which seeds pre-existing descriptors into `seenStepKeys` and starts transcripts at EOF.

### 中文

- **修复：被 idle 回收的轮次不再丢失最终答复（修复 #128 bug 2，回应 #127）。** 当 5s 回收发生在「最终 `PLANNER_RESPONSE` 已写入 agy `transcript.jsonl`、但尚未由 stdout 刷出」的时间窗内时，合成的 result 里 `response` 是空串，DSH 因此显示「正常完成」却**没有任何正文气泡**——这会被读成任务成功，而实际结果未确认。新增 `recoverFinalReply()`：有界读取（≤256 KiB）`<brainDir>/.system_generated/logs/transcript.jsonl` 尾部，返回**最后一条 `USER_INPUT` 之后**、`content` 非空且**无待执行 `tool_calls`** 的 `PLANNER_RESPONSE`，并写入合成 result。恢复不到时改为中英双语提示「后台等待已结束、结果未确认、部分操作可能已执行」；该轮仍以正常 finish 收尾，已有答复的回合完全不受影响。
- **上游已修复并核实**：#128 bug 1（`--conversation` 续接时重放历史子代理横幅）已由 v0.6.35 的 `SubagentTracker` 基线机制覆盖（`resumed` + `baselineExisting()`，把既有描述符预先记入 `seenStepKeys` 并把 transcript 起点设在 EOF）。

## 0.6.35 (2026-11-18)

### English

- **Risk control & quota pacing:** Added quota burn-rate & reset-pacing estimator (`common/quota-pacing.ts`), serialized burst spawns via `spawn-limiter.ts`, tightened false `authRequired` prevention against transient auth-check jitter (`pool-auth.ts`, `failure.ts`), and avoided aggressive/redundant network probes (`http.ts`, `token.ts`, `refresh.ts`, `warmup/service.ts`).
- **Instant model sync & 1-click reauth:** Pushed live model-catalog updates cleanly to DSH's session picker and added direct per-account 1-click re-authentication (`/pool/begin-add`, `AccountsPanel`, `useAuthFlow`) plus ETag/304 conditional polling on `/plugins/agy-link/status`.
- **Subagent state consistency & `CANCELED` handling:** `SubagentTracker` now baselines pre-existing descriptors when `conversationId` arrives late via `setConversationId()` on resumed turns (stopping stale `SUBAGENT_STATE_ALIVE` files from re-announcing as newly opened), honors descriptor `state` (never announces `已启动协同专员` for killed/failed descriptors), polls `ALIVE -> KILLED/STOPPED` transitions and transcript `ERROR`/`CANCELED` statuses, and surfaces `CANCELED` tool steps cleanly across `parser.ts`, `EventMapper`, and `tool-watchdog.ts` (including dropping idle-grace exemption when a subagent spawn fails or cancels).
- **Performance, UI & SSOT architecture:** O(1) SQLite metadata caching & async `git` HEAD lookup (`git-head.ts`), zero unkeyed React array-child warnings across client components, locales split under `src/client/locales/`, zero-redundancy domain consolidation (`quota-pacing.ts`, `countdown.ts`, `models/parse.ts`, `service-helpers.ts`), and living `.spec/` single-source-of-truth specifications across 225 modules.

### 中文

- **风控与额度节律保护**：新增额度消耗速率与重置节律估算（`common/quota-pacing.ts`）、并发限流启动器（`spawn-limiter.ts`），收紧瞬时鉴权抖动对 `authRequired` 的误判（`pool-auth.ts`、`failure.ts`），避免过度轮询与冗余网络探测。
- **模型列表实时同步与一键重登**：切换账号/刷新目录时及时同步推送更新到 DSH 会话模型选择器；新增账号池一键原位重登（`/pool/begin-add`、`AccountsPanel`、`useAuthFlow`）及 `/status` ETag/304 条件轮询，减少高频重绘与状态抖动。
- **子代理状态一致性与 `CANCELED` 收口**：修复 `SubagentTracker` 在续接会话延迟拿到 `conversationId` 时漏做历史基线导致重放旧 `SUBAGENT_STATE_ALIVE` 为「已启动协同专员」的问题；校验描述符 `state`（初始即终止不误报启动）、持续感知 `ALIVE -> KILLED` 跃迁与 `transcript.jsonl` 中的 `ERROR`/`CANCELED` 状态；并在 `parser.ts`、`EventMapper` 与 `tool-watchdog.ts` 中将 `CANCELED` 工具步按异常收口（子代理派发失败/取消时立即解除 idle 回收豁免）。
- **性能、前端零告警与 `.spec/` 单一事实源**：SQLite 元数据 O(1) 缓存、异步 `git HEAD` 查询（`git-head.ts`）、修复前端数组子元素缺 `key` 告警、拆分 `src/client/locales/`、收敛冗余逻辑，并建立覆盖 225 模块的 `.spec/` 活文档。

## 0.6.34 (2026-11-18)

### English

- **Fix(regression from v0.6.32/PR #119): subagent turns no longer die 5s after going idle (fixes #124).** Two linked defects. (1) `RunRecording.hasResult` was `resultConversationId !== null`, but `init` sets that id on the very first frame — so it was true before any `result` envelope, the synthetic result appended on an idle-grace kill never ran, and every such turn ended in `agy stream ended without a result event`. It now reflects an actual `result` event; the conversation id still comes from `init`. (2) The 5s idle reaper could not tell an orphaned background command from agy legitimately waiting for `invoke_subagent` / `send_message` / `run_workflow` / `swarm`. `RunningProcess.exemptIdleGrace()` now suspends the reaper while such a tool is outstanding (raised by the tool watchdog, cleared when the root agent speaks again), and new stdout output cancels a pending kill so a wake-up cannot race it. The orphan reaper still fires once the wait ends, and `maxTurnMinutes` / the activity watchdog still bound the total.
- **Fix(diagnostics): a stale model snapshot heals itself before failing the turn (fixes #125).** `accountSupportsModel()` still answers per account — that answer routes requests, so corroborating across accounts made selection pick an account that could not serve the model. Instead, when EVERY enabled account is denied *solely* because the requested model is missing from its per-model snapshot, `selectSessionAccount()` now refreshes pool quotas + catalog once (20s cap, non-forced so cooldowns are respected) and retries selection. A genuinely unsupported model simply fails the retry; quota/auth/cooldown blockers never trigger the refresh.
- **Refactor(modules):** extracted `src/provider/tool-watchdog.ts` and `src/host/model-support.ts` so `attempt.ts` / `pool.ts` stay under the 600-line budget with cohesive units rather than compressed comments. Test margins for two subprocess-based suites were widened so a cold Node start on a busy host cannot fail them spuriously.

### 中文

- **修复(v0.6.32 / PR #119 的回归)：子代理轮次不再在空闲 5 秒后被误杀（修复 #124）。** 两个联动缺陷。(1) `RunRecording.hasResult` 原先判断 `resultConversationId !== null`，而 `init` 在第一帧就写入了该 id——于是任何真实运行从第一帧起 `hasResult` 就为真，idle 宽限终止时合成的 result 成了死代码，每轮都以 `agy stream ended without a result event` 结束。现在只认真正的 `result` 事件；会话 id 仍由 `init` 提供。(2) 5 秒 idle 回收器无法区分「残留后台命令」与「agy 正常等待子代理回报」。新增 `RunningProcess.exemptIdleGrace()`：子代理协作工具未完成时挂起回收器（由工具看门狗置位、根 Agent 再次发言时清除），并让新的 stdout 输出取消已挂起的终止，避免唤醒竞态被误杀。等待结束后残留后台任务仍会被回收，总时长仍受 `maxTurnMinutes` 与活动看门狗约束。
- **修复(诊断)：陈旧模型快照在整轮失败前先自愈一次（修复 #125）。** `accountSupportsModel()` 仍按账号作答——该答案用于路由，跨账号互证会让选择器挑到无法服务该模型的账号。改为：当**所有启用账号都仅因「型号不在 per-model 快照」被淘汰**时，`selectSessionAccount()` 先刷新一次号池额度与目录（上限 20s、非强制以尊重冷却），再重试选择。型号确实不受支持时重试仍失败；额度/认证/冷却类阻塞不会触发刷新。
- **重构(模块)**：抽出 `src/provider/tool-watchdog.ts` 与 `src/host/model-support.ts`，让 `attempt.ts` / `pool.ts` 以高内聚单元而非压缩注释维持在 600 行预算内。两处子进程测试的 margin 放宽，避免忙主机上冷启动 Node 造成的假失败。

## 0.6.33 (2026-11-17)

### English

- **Fix(diagnostics): "model not in catalog" is no longer reported as a missing plan (fixes #120, #122).** `explainIneligibility()` used one `'unsupported'` reason for both "the account has no access to this family/plan" and "this model id isn't in the account's catalog"; `unavailableError()` then always hinted `requires a plan with google enabled`. That sent users account-shopping when every account simply lacked the model. A distinct `'model-unsupported'` reason now produces a targeted message ("not in any enabled account's catalog — refresh the model list or pick a listed model; NOT a missing plan"), while genuine family-level `unsupported` keeps its original wording.
- **Fix(models): a stale/fallback `agy models` snapshot can no longer veto the account's own quota groups (fixes #122).** `accountSupportsModel()` treated a negative `source: 'discovered'` catalog as authoritative even when the snapshot was captured while agy's auth was unavailable (a static 4/6-item fallback list) or simply stale. A discovered catalog still affirms positively; a *negative* entry now yields to explicit per-model quota evidence, so `gemini-4-hydrogen` from a fresh `/pool/refresh-quota` is selected without manually re-activating every account.
- Tests: new pure regression file for the reason split and stale-catalog veto, plus an updated error-message assertion. A family with no quota evidence still reports `unsupported`; a catalog with no quota evidence remains authoritative.

### 中文

- **修复(诊断)：「模型不在目录」不再误报为套餐缺失（修复 #120、#122）。** `explainIneligibility()` 把「账号没有该 family/套餐权限」与「该 model id 不在账号目录」都归为 `'unsupported'`，`unavailableError()` 于是一律提示 `requires a plan with google enabled`——用户会误以为掉权限而反复换号，实则所有账号都没有这个型号。现在新增独立的 `'model-unsupported'` 原因，文案改为「不在任何启用账号的目录里——刷新模型列表或换一个已列出的型号；不是套餐问题」；真正的 family 级 `unsupported` 文案保持不变。
- **修复(模型)：陈旧/兜底的 `agy models` 快照不再否决账号自身额度组（修复 #122）。** `accountSupportsModel()` 此前把 `source: 'discovered'` 目录的**否定**结果当权威，即使该快照是 agy 鉴权未就绪时打印的静态 4/6 条兜底清单、或已经陈旧。现在已发现目录仍可**正向确认**模型；但**否定**结果要让位于明确的 per-model 额度证据，因此执行 `/pool/refresh-quota` 后即可选到 `gemini-4-hydrogen`，无需逐账号手工 `set-active` 重探。
- 测试：新增纯函数回归覆盖原因分流与陈旧目录否决，并更新错误文案断言。无额度证据时 family 仍报 `unsupported`，无额度证据时目录仍为权威。

## 0.6.32 (2026-11-17)

### English

- **Fix(provider): a turn can no longer hang for hours on agy background tasks (merges PR #119).** When a command backgrounds itself (a dev server, or a GUI dialog blocking on an uncaught exception), agy's root agent finishes the reply but then waits up to 4h for the background task. Routine daemon stderr chatter (`fetchAvailableModels`, `token refreshed`, `loadCodeAssist`, …) was re-arming the stderr keepalive watchdog every ~6 minutes, so neither the 10-minute idle budget nor the 240-minute print timeout ever fired and `proc.outcome` never settled — DSH hung at `eventsFrom`. Now background stderr noise is filtered, `root agent idle; waiting …` starts a 5s grace then terminates the process tree (`idleGraceTerminated`), `classifyFailure()` treats that as a normal completion, and a synthetic successful `result` event closes the mapper/usage/finish chain when agy emitted no envelope. `openToolKeys` is released when the model resumes text/thinking or a tool reaches `RUNNING`, and `printTimeoutMinutes` respects `maxTurnMinutes` (default `longToolIdleMinutes: 240` is unchanged).
- **Refactor(timeouts): `IDLE_BACKGROUND_GRACE_MS` lives in `common/timeouts.ts`** alongside the other deadlines — no second constant inside `process.ts`. `.spec/process-lifecycle.md` documents the termination invariants (local, gitignored).
- Tests: five subprocess-bounded regressions (idle grace, both message forms, normal-completion classification, `RUNNING` tool card, noise not feeding the watchdog). Thanks to @Ronnoc for the diagnosis and patch.

### 中文

- **修复(provider)：一轮对话不再因 agy 后台任务挂起数小时（合并 PR #119）。** 命令自行后台化（dev server、未捕获异常卡住的 GUI 弹窗等）时，agy 根 Agent 已产出全部回复，却会为后台任务等待最多 4 小时；守护进程每约 6 分钟打印的例行 stderr 日志（`fetchAvailableModels`、`token refreshed`、`loadCodeAssist` 等）又不断喂狗，10 分钟空闲预算与 240 分钟 print 超时都不会触发，`proc.outcome` 永不 settle，DSH 卡在 `eventsFrom`。现在过滤后台噪声、识别 `root agent idle; waiting …` 后给 5s 宽限并终止进程树（`idleGraceTerminated`），`classifyFailure()` 视为正常完成；若 agy 未发 result envelope，则合成一条成功的 result 事件闭合 mapper/usage/finish 链。模型恢复 text/thinking 或工具进入 `RUNNING` 时释放 `openToolKeys`，`printTimeoutMinutes` 受 `maxTurnMinutes` 约束（缺省 `longToolIdleMinutes: 240` 不变）。
- **重构(超时常量)**：`IDLE_BACKGROUND_GRACE_MS` 与其他 deadline 一起收敛到 `common/timeouts.ts`，`process.ts` 不再另立常量。`.spec/process-lifecycle.md` 记录终止不变式（本地 gitignored）。
- 测试：5 条子进程有界回归（idle 宽限、两种文案、正常完成分类、`RUNNING` 工具卡片、噪声不喂狗）。感谢 @Ronnoc 的定位与补丁。

## 0.6.31 (2026-11-16)

### English

- **Refactor(host): extract the effort-unsupported persistence into its own store (5-day review).** `createEffortUnsupportedStore()` now owns the file path, the filter/dedupe rules, the picker notification and the live-reload invariant; the composition factory only wires it in. `src/host/services.ts` drops from 599 to 576 lines, giving the three modules that sat on the 600-line ceiling real headroom again. **No behaviour change** — the existing `HostServices` surface and `test/services.test.ts` contract are unchanged, and the new module has its own filesystem-level tests (filtering, invalid/missing file, live reload, dedupe, persistence failure). Architecture/budget gates stay at 215 modules, 0 cycles, 0 violations.

### 中文

- **重构(host)：把 effort-unsupported 持久化拆成独立 store（5 天全面 review）。** `createEffortUnsupportedStore()` 统一持有文件路径、过滤/去重规则、picker 广播与即时重载不变式；组合工厂只负责装配。`src/host/services.ts` 从 599 行降到 576 行，让三处贴在 600 行上限的模块重新有了余量。**行为零变化**：`HostServices` 对外形状与 `test/services.test.ts` 契约保持不变，新模块自带文件系统级测试（过滤、缺失/非法文件、外部修改即时生效、去重、写盘失败）。架构/预算门禁仍为 215 模块、0 环、0 违规。

## 0.6.30 (2026-11-16)

### English

- **Fix(parser): bounded protobuf varint lengths — no more main-thread hangs (fixes #116, merges PR #117).** `readVarint()` accumulated with `val |= (byte & 0x7f) << shift`, which coerces to signed 32-bit: `2 ** 31` decoded as `-2147483648`, and six-byte lengths wrapped the shift modulo 32 (`2 ** 35 + 1` → `9`). Both length-delimited walkers only checked the upper bound, so a negative/oversized length moved the cursor backwards (observed `pos = -2064995381` on a 336-byte buffer) and the synchronous parse wedged DSH's web listener. Lengths now accumulate numerically with a safe-integer check, offsets are validated, and both outer and field-20 walkers reject any length that exceeds the remaining bytes. Four subprocess-bounded regressions cover nested overflow, six-byte wraparound, valid sibling thoughts after malformed nesting, and truncated input — the dangerous cases run in a killable child so the suite itself cannot hang. Thanks to @MorseWayne for the stack trace, synthetic reproduction and patch.

### 中文

- **修复(解析器)：为 protobuf 长度 varint 加边界，避免主线程卡死（修复 #116，合并 PR #117）。** `readVarint()` 原先用 `val |= (byte & 0x7f) << shift` 累积，JS 位运算会截断成有符号 32 位：`2 ** 31` 被解成 `-2147483648`，六字节长度的 shift 还会按 32 回绕（`2 ** 35 + 1` → `9`）。两层 length-delimited walker 只检查长度上界，负长度会让游标大幅回退（现场 336 字节 buffer 上 `pos = -2064995381`），同步解析直接把 DSH web 监听器卡住。现在改为数值累积 + 安全整数校验、校验读取偏移，outer 与 field-20 两层均拒绝超过剩余字节数的长度。四条子进程有界回归覆盖多层嵌套溢出、六字节回绕、异常嵌套后仍能取到后续有效思考内容、截断输入；危险输入放在可被 kill 的子进程里，避免测试自身阻塞。感谢 @MorseWayne 提供堆栈、合成复现与补丁。

## 0.6.29 (2026-11-15)

### English

- **Fix(models): a transient refusal can no longer blacklist a model's reasoning efforts (fixes #115).** When agy's model-config fetch fails (e.g. a `loadCodeAssist` TLS timeout), its print-mode validation emits a perfectly well-formed `--effort is not supported for model "X"` even though `agy models` lists that level. `streamWithEffortRetry()` learned ANY such refusal as a static capability: the model went into `effort-unsupported.json`, `resolveModel()` stopped advertising `reasoning`, and DSH then rejected later turns with `UNSUPPORTED_REASONING_EFFORT` while the live catalog still showed `xhigh`. A new `ModelCatalog.advertisedEfforts()` collects the efforts the **discovered** catalog (base + per-account) advertises; a refusal that contradicts it is still replayed without `--effort` (the #67 invariant) but is NOT persisted. Fallback entries are deliberately not evidence.
- **Fix(models): `effort-unsupported.json` is now live-reloaded.** The host no longer caches the file for the process lifetime, and `EffortPolicy` rebuilds when the seed changes (keeping refusals learned in the current process), so an operator clearing a false entry no longer needs to restart DSH.
- Tests: real discovered-catalog regression (refusal not learned, effort row preserved), external-edit visibility, and file re-read. Thanks to @AlaIchhe for the timeline, transcript evidence and the minimal reproduction.

### 中文

- **修复(模型)：瞬时拒绝不再把模型的思考档位永久拉黑（修复 #115）。** agy 在模型配置拉取失败（如 `loadCodeAssist` TLS 超时）时，print-mode 硬校验会输出**格式完全合法**的 `--effort is not supported for model "X"`，而 `agy models` 明明列着该档位。`streamWithEffortRetry()` 此前把任何这类拒绝当作静态能力学习：写入 `effort-unsupported.json`、`resolveModel()` 不再发布 `reasoning`，于是 DSH 后续轮次直接抛 `UNSUPPORTED_REASONING_EFFORT`，档位行永久消失，而实时目录仍显示 `xhigh`。新增 `ModelCatalog.advertisedEfforts()` 汇总**已发现**目录（base + 各账号）声明的档位；与目录矛盾的拒绝仍按 #67 重放一次（不带 `--effort`），但**不落盘、不收回能力声明**。fallback 阵容是静态镜像，不作为证据。
- **修复(模型)：`effort-unsupported.json` 现在即时生效。** 宿主不再对文件做进程级缓存，`EffortPolicy` 在 seed 变化时重建（保留本进程学到的条目），运维清空误学条目后无需重启 DSH。
- 测试：真实已发现目录回归（矛盾拒绝不学习、档位行保留）、外部修改即时可见、文件重读。感谢 @AlaIchhe 提供时间线、transcript 证据与最小复现。

## 0.6.28 (2026-11-15)

### English

- **Fix(auth): a terminal TOS quarantine can no longer be cleared by the same warmup request (fixes #114).** v0.6.26 correctly marked a `TOS_VIOLATION` account `authRequired`, but `handlePoolWarmup` then ran an unconditional `refreshAccountQuota(acc, true)`; the quota pipeline (and boot hygiene / token refresh) calls `clearAuthRequired` on any successful refresh. A banned account still has a valid refresh token, so the flag was set and cleared within one HTTP request, and `needsAuthReverify` would have retried it every 10 minutes. `clearAuthRequired(id, force = false)` now refuses to lift a terminal ban; only **explicit user actions** (a completed OAuth login or a fresh credential import) pass `force: true`. `needsAuthReverify()` excludes terminal errors. Regression tests: pure classifier, real `AccountPoolManager` stickiness, and a route-level warmup → forced quota refresh → still `authRequired` test.

### 中文

- **修复(认证)：TOS 终态隔离不再被同一轮 warmup 清除（修复 #114）。** v0.6.26 已正确把 `TOS_VIOLATION` 账号标为 `authRequired`，但 `handlePoolWarmup` 随后无条件执行 `refreshAccountQuota(acc, true)`，而配额流水线（以及启动凭据恢复、token 刷新）在任何一次刷新成功后都会调用 `clearAuthRequired`。被停用账号的 refresh_token 仍然有效，于是「打标记 → 清标记」发生在同一次 HTTP 请求内，`needsAuthReverify` 还会每 10 分钟重试一次。现在 `clearAuthRequired(id, force = false)` 拒绝解除终态封禁；只有**显式用户操作**（完成 OAuth 登录、重新导入凭据）传入 `force: true`。`needsAuthReverify()` 也排除终态错误。回归测试覆盖：纯分类器、真实 `AccountPoolManager` 的粘性，以及路由级「预热 → 强制配额刷新 → authRequired 仍为真」。

## 0.6.27 (2026-11-15)

### English

- **Fix(security): DSH plan mode is now read-only at the agy layer (issue #113, part 2).** `permissionMode` was always taken from the static config (default `skip` → `--dangerously-skip-permissions`), so during a plan-mode turn agy could still write files and the `exit_plan_mode` approval card only constrained the prompt. A new `effectivePermissionMode()` forces `--mode plan` when the host is in plan mode, using the presence of the `exit_plan_mode` tool as a **current-turn** signal so exiting plan mode immediately restores the configured mode; auxiliary calls keep their existing read-only policy. Pure decision matrix + real-spawn argv regression tests.
- **Not planned: interactive `ask_question` / `/grill-me` (issue #113, part 1).** This is not a filter bug: agy's `-p` / `--input-format stream-json` print mode is one-way and auto-answers `ask_question` with `User Skipped`. Making it interactive requires replacing the bridge's transport with ACP (`agy acp`, stdio JSON-RPC) — a different session lifecycle, streaming protocol and tool-mirroring path, i.e. a separate architectural project, not a patch. The question card rendering already exists; it appears after the turn because print mode cannot pause. Tracked in the issue reply, not shipped here.

### 中文

- **修复(安全)：DSH plan mode 在 agy 层也强制只读（issue #113 第 2 项）。** `permissionMode` 此前只取静态配置（缺省 `skip` → `--dangerously-skip-permissions`），所以规划轮次里 agy 仍能直接写文件，`exit_plan_mode` 审批卡只约束了提示词。新增 `effectivePermissionMode()`：当宿主处于 plan mode 时强制 `--mode plan`，并以「本轮提供了 `exit_plan_mode` 工具」作为当前轮次信号（避免历史里的 plan 提示词让会话永久只读），退出 plan mode 立即恢复配置值；辅助调用沿用既有只读策略。纯函数矩阵 + 真实 spawn argv 双重回归测试。
- **暂不实现：交互式 `ask_question` / `/grill-me`（issue #113 第 1 项）。** 这不是过滤逻辑缺陷：agy 的 `-p` / `--input-format stream-json` 是单向 print 模式，会把 `ask_question` 自动回填 `User Skipped`。要真正交互必须把桥接层传输协议换成 ACP（`agy acp`，stdio JSON-RPC），涉及完全不同的会话生命周期、流式协议与工具镜像链路，属于独立架构项目而非补丁。问题卡片渲染已存在，只是因为 print 模式无法暂停而出现在轮次结束之后。已在 issue 回复中说明，本版本不发布该能力。

## 0.6.26 (2026-11-15)

### English

- **Fix(goal): only trust `<goal_complete>` on a user-role message (merges PR #111).** `isGoalToolContinuation()` matched the marker as a plain substring on every message role, so any tool result that merely *printed* the literal string (e.g. grepping this package's own `dist/index.js` doc comments) short-circuited the next request into a zero-content `finish(stop)` that DSH records as a normal completion — three silent replies in a row in the reported incident. The textual marker is now gated on `m.role === 'user'`; the genuine `source.kind === 'tool-goal'` notice still short-circuits. Regression test built from the real grep output plus an assistant echo. Thanks to @AlaIchhe for the diagnosis and RED-first test.
- **Fix(auth): imported Windows credentials no longer create a permanent 401 deadlock (fixes #112).** `/agy import` on a Windows primary account hand-built a token document without `expiry`; `getValidAccessTokenUncached()` read the missing expiry as "valid forever", so the stale access token was reused until Google rejected it, and every refresh path (`force:true` warmup/quota) reused the same judgment — a self-inflicted, unrecoverable loop. The import now uses `buildAgyCredentialDoc()` (the same single writer as the on-disk token file, always with an expiry or a bounded fallback), and a token with **no known expiry** is treated as needing refresh/validation rather than fresh.
- **Fix(warmup): terminal TOS bans are quarantined instead of probed every 5 minutes (fixes #112).** 403 `TOS_VIOLATION` responses were truncated to 160 characters (losing `appeal_url`) and returned as an ordinary failure, so `authRequired`/cooldowns stayed empty. Errors now keep up to 2000 characters plus an explicit `Appeal:` link; a `TOS_VIOLATION` marks the account `authRequired` and logs the full reason, stopping the scheduled loop. Pure classifier + injected-network regression tests cover both.

### 中文

- **修复(goal)：`<goal_complete>` 仅信任 user 角色消息（合并 PR #111）。** `isGoalToolContinuation()` 此前把该标记当普通子串匹配所有角色；工具输出只要「打印」出这串字面量（例如 grep 本包 `dist/index.js` 的文档注释），下一轮请求就会被短路成零内容 `finish(stop)`，而 DSH 将其记为正常完成——报告里连续三轮空白回复。现文本标记限制在 `m.role === 'user'`，真正的 `source.kind === 'tool-goal'` 通知仍正常短路。回归测试用真实 grep 输出与 assistant 回声构造。感谢 @AlaIchhe 的定位与 RED-first 测试。
- **修复(认证)：Windows 导入凭据不再造成永久 401 死锁（修复 #112）。** `/agy import` 在 Windows 主账号分支手工拼装了缺少 `expiry` 的 token 文档；`getValidAccessTokenUncached()` 把「缺失 expiry」当成永久有效，旧 access_token 一直复用到 Google 拒绝，而 `force:true` 的预热/额度刷新同样绕不过该判断——一次导入就自造不可逆死循环。现在导入复用 `buildAgyCredentialDoc()`（与磁盘 token 文件同一写入器，必带 expiry 或有界兜底），且**未知 expiry 一律视为需要刷新/校验**而非新鲜。
- **修复(预热)：TOS 终态封禁改为隔离，不再每 5 分钟空转（修复 #112）。** 403 `TOS_VIOLATION` 此前被截到 160 字符（丢失 `appeal_url`）并按普通失败返回，`authRequired`/冷却一直为空。现在保留最多 2000 字符并显式附 `Appeal:` 链接；`TOS_VIOLATION` 会把账号标为 `authRequired` 并记录完整原因，停止定时探测。纯分类器 + 注入网络层的回归测试均已覆盖。

## 0.6.25 (2026-11-15)

### English

- **Perf(client): scope DOM scanning so streaming no longer sweeps the whole document (merges PR #110).** `scanAndEnhanceImages()` runs on a 100ms debounce for every DOM mutation; it previously re-queried every `a[href]` for three separate enhancers and walked every markdown container on each pass, even when nothing new existed. Links are now visited once (`data-agy-link-scanned`), image/video/file dispatch is a single pass, alt-span work exits early when no unenhanced spans remain, and origin rewrites skip already-processed images. Thanks to @Ronnoc for the profiling and patch.
- **Fix(client): a streaming markdown change re-evaluates previously skipped alt spans.** The perf pass stamps non-matching alt spans as scanned; without a guard, a span present before its `![...](file:///...)` link streamed in would be skipped forever. Containers now carry a short text fingerprint, and a changed fingerprint clears the stamps so the span is retried — the fast path stays a single attribute query. Regression test reproduces the two-chunk stream.

### 中文

- **性能(客户端)：收敛 DOM 扫描范围，避免流式输出时全文档轮询（合并 PR #110）。** `scanAndEnhanceImages()` 在每次 DOM 变更的 100ms debounce 上执行，旧实现对全部 `a[href]` 跑三遍增强器、并遍历页面上每个 markdown 容器，即使没有新节点也重复解析。现在链接只访问一次（`data-agy-link-scanned`）、图片/视频/文件判断合并为单趟、无未处理 alt span 时快速返回、已改写的图片不再重复处理。感谢 @Ronnoc 的定位与补丁。
- **修复(客户端)：markdown 文本变化后重新评估此前跳过的 alt span。** 性能优化会把「当前没有本地图片匹配」的 span 标记为已扫描；若 span 先于 `![...](file:///...)` 链接出现（流式分块），就会永久跳过。现为每个容器保存短文本指纹，指纹变化时清除标记并重试；快速路径仍只是一次属性查询。新增两段式流式回归测试。

## 0.6.24 (2026-11-14)

### English

- **Fix(client): toggling `poolWideCatalog` now refreshes the model picker immediately (fixes #108, #109).** `/config` only emitted `llm/adapters-updated` for `hiddenModels`, so switching the just-shipped pool-wide catalog flag changed the setting and `/status` but left DSH's cached model selector showing the old account's models until a restart. Both keys that change the visible model set now announce a picker update; the HTTP-contract test pins the event count. Note for multi-account Windows users: `agy models` discovery still reads the machine-wide credential slot, so if a secondary account's probe returns only the primary account's basic models, the union cannot invent Argon/Hydrogen — that is an upstream credential-isolation limitation, not a filter in this plugin.

### 中文

- **修复(客户端)：切换「号池全量模型并集」后立即刷新模型选择器（修复 #108、#109）。** `/config` 此前只对 `hiddenModels` 广播 `llm/adapters-updated`，导致刚上线的 `poolWideCatalog` 开关虽然写入了配置、状态也变了，DSH 缓存的模型列表却仍是旧账号的，必须重启才生效——表现为「开关没作用」。现两个会改变可见模型集合的配置键都会触发选择器刷新，HTTP 契约测试锁定事件次数。另说明：Windows 多账号下 `agy models` 探测仍读取机器级凭据槽，若备用账号的探测被系统凭据劫持、只返回主账号的基础模型，并集也不会凭空补出 Argon/Hydrogen；这属于上游凭据隔离限制，不是本插件的过滤逻辑。

## 0.6.23 (2026-11-14)

### English

- **Feat(models): opt-in pool-wide model catalog (fixes #107).** Since v0.6.21 the picker showed only the ACTIVE account's models, so a model owned by another account (e.g. Argon on a backup account) could not be selected even though `selectSessionAccount()` already routes via `pool.selectAccount(family, model)` and self-heals on a "model not recognized" refusal. The new `poolWideCatalog` switch (default `false`) makes `listAvailableModels()` use the already-tested `getUnion(enabledAccounts, pool)`; the scheduler then routes to an account that can serve the chosen model without a manual "set active" round-trip. Available in Settings, via `DSH_AGY_POOL_WIDE_CATALOG`, and through the guarded `/config` endpoint; `/status` exposes its state. Default off keeps strict single-account isolation unchanged. Covered by a two-account heterogeneous-catalog regression test, config-precedence, HTTP-contract, SSR row and four-locale dictionary tests. Thanks to @Ronnoc for the proposal and the precise code walkthrough.

### 中文

- **新增(模型)：号池全量模型并集开关（修复 #107）。** v0.6.21 起模型选择器只显示当前活动账号的模型，异构权限多账号场景下，备用账号独有的模型（如 Argon）即使底层已支持按模型自动调度也无法被选中。`poolWideCatalog`（默认关闭）让 `listAvailableModels()` 改走现成的 `getUnion(enabledAccounts, pool)`，选中后由 `selectAccount(family, model)` 自动路由到支持该模型的账号，无需先手动「设为当前使用」。设置面板、`DSH_AGY_POOL_WIDE_CATALOG` 环境变量与受白名单保护的 `/config` 均可配置，`/status` 同步状态；默认关闭保持严格单账号隔离不变。异构双账号目录回归测试、配置优先级、HTTP 契约、SSR 行与四语言字典测试均已覆盖。感谢 @Ronnoc 的提案与精确定位。

## 0.6.22 (2026-11-13)

### English

- **Fix(mirror, ptc): drop the top-level `return` from the replay program (fixes #103).** In Code/PTC Mode the generated `run_code` wrapper emitted `return await tools['agy_tool'](...)`; DSH's REPL validator rejects a top-level `return` with `Return statement is not allowed here`, so *every* mirrored agy tool step failed. The wrapper now ends with `await tools['agy_tool'](...)` (final expression), which evaluates in both REPL and function-body runtimes. `parseMirrorInvocation` still accepts legacy `return await` programs; regression test pins both shapes. Thanks to @lzh-marble for the precise report and @fall2wish for PR #104.
- **Feat(client): hide the header status badge and the per-reply translate button (fixes #105).** Two opt-out switches — `showHeaderBadge` and `showTranslateAction` (default `true`) — are available in the settings panel, via `DSH_AGY_SHOW_HEADER_BADGE` / `DSH_AGY_SHOW_TRANSLATE_ACTION`, and through the guarded `/config` endpoint. The `/status` snapshot feeds them into a single `isUiVisible()` rule; only an explicit `false` hides anything, so a missing/older status payload never makes the UI blink out. On narrow viewports (≤680px) the badge text is hidden by CSS, leaving just the status dot. Translation cards, `/tsl` and auto-translate are unaffected. Covered by config-precedence, HTTP-contract, SSR, jsdom and four-locale dictionary tests.
- **Fix(pool): an explicit `home` argument now wins over `DSH_STATE_DIR`.** `defaultPoolDir(home)` used to return the parent process's state dir whenever the env var was set, breaking isolated-account path recovery (and the regression test in any environment that exports `DSH_STATE_DIR`). Production callers pass no argument and keep using the state dir.
- **Fix(transport): the 30s route deadline no longer kills slow translations (code-review blocker).** `/translate` fronts a full agy turn (`translateTimeoutMs` defaults to 120s, medium takes 20–45s); with the general deadline the host answered 504 first and the exactly-once `sendJson` then discarded the real 200. The route now uses `longRouteTimeout(cfg.translateTimeoutMs)` (job budget + 15s slack). `sendJson` swallows aborted-socket write errors so a late timeout callback cannot crash the host, and the manual quota-refresh dedupe entry now belongs to the real work (90s hard cap) instead of a 30s race that let a second `agy /usage` pipeline overlap. Fake-timer regression tests cover both.
- **Fix(models): a failed catalog discovery no longer self-excites `listModels` (fixes #106).** With an active pool account, every `listModels()` called `forceRefreshAndNotify()`, which unconditionally emitted `llm/adapters-updated`; DSH's browser answered by re-reading the model catalog, closing a `listModels → refresh → announce → listModels` loop. Discovery failure never populated the per-account catalog, so the loop never converged (one `agy models` spawn per cycle). Read paths now use the new throttled `ensureAccountCatalog()` (change-only announcements, per-account 60s retry stamps), and `forceRefreshAndNotify()` no longer announces a failed first discovery while keeping account-switch semantics. A regression test reproduces the browser feedback loop and proves 20 reads → 1 probe → 0 announcements. Thanks to @Rey50 for the analysis and offline reproduction.
- **Fix(runtime): the idle watchdog no longer kills a healthy child after a blocked host event loop.** libuv runs the timers phase before the poll phase, so an expired watchdog could fire before queued stdout/stderr from an actively-writing child was delivered — a false timeout that also made the two keep-alive tests flake under a fully parallel `npm test` (the Publish gate). One short grace (`WATCHDOG_GRACE_MS`, capped at the run's own idle budget) lets that output re-arm the watchdog; a deterministic test blocks the loop on purpose and asserts the run survives.
- **Fix(console): "同步中" no longer spins forever — every request now has a hard deadline.**
  - Three independent causes stacked: host routes were bare `void (async () => …)()` IIFEs (a thrown dependency became an unhandled rejection and **no HTTP response at all**), `refresh-quota` awaited a 20s `agy /usage` spawn plus several REST calls before answering, and browser writes had no timeout (only the 3s status poll did).
  - `runRoute()` in `respond.ts` is now the single guard for all 23 async routes: a rejection returns 500, a hang past `ROUTE_TIMEOUT_MS` returns 504, and `sendJson` is exactly-once so a late body cannot write a second head. No duplicated per-route error handling.
  - `refresh-quota` answers immediately with `pending: true` and runs the refresh in the background (deduped per account, with its own deadline so a hung pipeline cannot block future syncs). The existing 3s status poll delivers fresh numbers; the toast now says "syncing" instead of claiming "refreshed".
  - Client `postJson`/`getJson` share one `timedSignal()` helper and a `useBusyAction()` watchdog: no busy flag can outlive `WRITE_TIMEOUT_MS + 5s`. All timeouts live in `src/common/timeouts.ts`.
- **Fix(models): one source of truth for models & thinking levels — the DSH picker now matches agy exactly, with zero duplicate definitions.**
  - **`xhigh` no longer leaks in as a fake model.** agy 1.5.7 lists `gemini-4-hydrogen-xhigh`; the fold only knew `low/medium/high`, so DSH showed **both** `Gemini 4 Hydrogen` and `Gemini 4 Hydrogen (XHigh)` as separate models. Effort suffixes now come from `agy --help` (`low|medium|high|xhigh|max`) and are matched longest-first, so Hydrogen is ONE model with four levels, `xhigh` rendered as **Extra** (agy's own picker label).
  - **The catalog is agy's catalog.** Fallback lineup refreshed to `agy models` 1.5.7 (adds `gemini-4-hydrogen`, `gemini-pro-orchestrator-g1-pro`; drops the retired Claude 4.6 line and `gemini-4-carbon`, which agy lists as *Unavailable*). Folded entries are now emitted in `agy models`' own order, so Orchestrator sits third, not last. A regression test replays the verbatim 1.5.7 output and asserts the fallback line-up is byte-identical to discovery.
  - **Zero-redundancy vocabulary.** `src/common/reasoning.ts` is now the only definition of the effort list/labels/suffix parsing; `src/common/model-lineup.ts` the only place concrete model ids live. The settings default-effort buttons, the translate/image effort dropdowns, the model-visibility chips and `agy_ask`'s help text are all derived from the live catalog — the four independent hardcoded `low/medium/high` copies are gone. The defaults dropdown now offers `Extra` because the catalog exposes it.
  - `agy_ask`: a level written into the model word (`"gemini-4-hydrogen extra"`) is now honoured as `--effort` instead of being silently dropped.
- **Fix(release): publishing now retries transient registry failures and verifies the version actually lands.**
  - v0.6.19 and v0.6.20 both got GitHub Releases that were never installable: a single transient `404 Not Found - PUT https://registry.npmjs.org/dsh-agy-link` killed `npm publish`, and nothing checked whether the version was readable. v0.6.21 succeeded minutes later with the same token.
  - `scripts/publish-retry.mjs` now: skips an already-published version (idempotent re-runs), retries only transient errors with backoff, fails fast on fatal auth/version errors, and polls `npm view <name>@<version> version` after a successful publish. Slow registry propagation (2–6 min observed) is a WARNING, not a failed run; `PUBLISH_STRICT_VERIFY=1` makes it fatal for canaries. Publish workflow uses the wrapper.
  - 8 unit tests cover classification, retry/exhaustion, fatal fast-fail, idempotency, and post-publish verification.
- **Fix(test): widen the watchdog keep-alive tests' timing margin.** Two `proxy-keychain` tests timed out at 800ms whenever a fully parallel `npm test` starved the parent event loop; they are a Publish gate, so the flake could block releases. Child activity now outlives a 2000ms idle budget with the same keep-alive semantics. Full suite: 1028/1028.
- **Feature: subagent activity streams live into DSH, and local file links open in the native right Sidebar.**
  - **Live subagent progress.** New `src/features/subagent/tracker.ts` follows agy's `brain/<conversationId>/.system_generated/` tree while a run is active: it discovers every `subagents/*.json` descriptor (nesting included), then tails each worker's `transcript.jsonl` and emits one `stepKind: 'subagent'` event per tool call and per planner milestone. A 40-minute delegation no longer looks like a single frozen `invoke_subagent` card — the reasoning channel shows which file each worker reads or edits, which command it runs, which concept art it generates. Every emitted event also refreshes the idle watchdog, because a worker writing to disk is real progress.
  - **Bounded tailing.** Each poll reads only the bytes appended since the previous one and buffers a half-written trailing line, so an hours-long transcript costs one small read per tick instead of a full re-read and re-parse.
  - **Honest failure reporting.** Unexpected tracker errors go to the run logger instead of being swallowed; ordinary churn (a row still being written, a rotated file, a denied read) stays quiet.
  - **Subagent cards.** `invoke_subagent` now reads the flat `Role`/`TypeName` argv agy actually sends, so the mirror presenter and the client card both title the call `Subagent: DeepInvestigator (Deep Game Investigator)`; `toolStepBrief` follows the same keys.
- **Feature: local file links open in DSH's native right Sidebar.**
  - The provider rewrites `[label](file:///…)` to the plain local path before DSH renders the Markdown (keeping a `#L…` anchor in the form DSH already parses), so a delivered artifact becomes a native file chip whose click opens the right Sidebar — no plugin code involved.
  - Replies that already rendered a raw `file://` anchor are intercepted by the client scanner: clicking the link text opens the same `dsh-resource://file/session/<sessionId>/<path>` address through `ctx.sidebarRight.openResource` (no extra badge — the link is the affordance; a `#L12` anchor rides as `params.line`, and a path inside the workspace travels relative, exactly as `fileAddressFor` builds it). If no preview tab type can claim that address (web/headless profiles) the click falls back to the OS opener instead of reporting a false success.
  - Opening no longer depends on the file's shell association: `/plugins/agy-link/open` resolves `~` paths, `#L12-L40` anchors and Antigravity's `brain/` directories (now media search roots), so an artifact under `~/.dsh/agy-accounts/…` stops 404ing.
- **Fix(windows): opening a local file honours the registry's modern default app.** `cmd /c start` silently did nothing when the `.md` association pointed at an uninstalled program; the opener now tries PowerShell `Start-Process` first (the ShellExecute path that respects the user's current choice, e.g. VS Code), then `code`/`notepad` for text files, then reveals the file in Explorer, and passes `/select,<path>` as the single argument Explorer expects.
- **Fix(test): the full suite is green on Windows.** Three cases redirected `HOME` alone although `os.homedir()` reads `USERPROFILE` there — they now redirect both (and no longer risk reading the developer's live token file); a path assertion compared `/`-separated prefixes against `path.join` output; the symlink-escape case is skipped where symlink creation is not permitted. Full suite: 1035/1035 (1 environment skip).

### 中文

- **修复(镜像, ptc)：移除重放程序的顶层 `return`（修复 #103）。** 代码 / PTC 模式下生成的 `run_code` 包装脚本是 `return await tools['agy_tool'](...)`，而 DSH 的 REPL 语法校验不接受顶层 `return`（报 `Return statement is not allowed here`），导致每个 agy 工具步骤的镜像回放都失败。现改为以 `await tools['agy_tool'](...)` 作为末表达式，在 REPL 与函数体两种运行时下都能求值；解析器仍兼容旧的 `return await` 脚本，两种形态均有回归测试。感谢 @lzh-marble 的精确定位与 @fall2wish 的 PR #104。
- **新增(客户端)：可隐藏会话头状态徽标与单条翻译按钮（修复 #105）。** 设置页新增 `showHeaderBadge`、`showTranslateAction` 两个开关（默认开启），同时支持 `DSH_AGY_SHOW_HEADER_BADGE` / `DSH_AGY_SHOW_TRANSLATE_ACTION` 环境变量与受白名单保护的 `/config` 接口。状态快照经统一的 `isUiVisible()` 规则下发：只有显式 `false` 才隐藏，状态未到达或旧宿主没有该字段时保持可见，不会闪退。窄屏（≤680px）下徽标文字自动隐藏、只留状态圆点。译文卡片、`/tsl` 与自动翻译功能均不受影响。配置优先级、HTTP 契约、SSR、jsdom 与四语言字典均有对应测试。
- **修复(号池)：显式传入的 `home` 优先于 `DSH_STATE_DIR`。** 此前只要环境变量存在，`defaultPoolDir(home)` 就忽略参数直接返回父进程状态目录，破坏了隔离子账号的路径恢复逻辑（在导出该变量的环境中也会让回归测试失败）。生产调用不传参数，行为不变。
- **修复(传输层)：30s 通用路由超时不再掐断慢速翻译（代码评审阻断项）。** `/translate` 承载一整轮 agy 调用（`translateTimeoutMs` 缺省 120s，medium 实测 20–45s）；套用通用 deadline 会先回 504，而 `sendJson` 的恰好一次语义会丢弃随后真正的 200 —— 「译成人话」在慢速档位必然失败。现改为 `longRouteTimeout(cfg.translateTimeoutMs)`（任务预算 + 15s 宽限）。`sendJson` 同时吞掉客户端断连时的写异常，避免迟到的超时回调拖垮宿主；手动额度刷新的去重条目改由真实工作持有（90s 硬上限），不再被 30s 竞速提前释放而让第二次 `agy /usage` 叠加。两处均有假时钟回归测试。
- **修复(模型)：目录发现失败时不再让 `listModels` 自激循环（修复 #106）。** 存在当前池账号时，每次 `listModels()` 都会调用无条件广播的 `forceRefreshAndNotify()` → 发出 `llm/adapters-updated` → DSH 浏览器重读模型目录 → 再次 `listModels`，形成闭环；而发现失败不会写入该账号的目录缓存，循环永不收敛，每圈还会 spawn 一次 `agy models`。读路径现改走带节流的 `ensureAccountCatalog()`（仅在内容真正变化时广播，按账号记录 60s 重试时间戳），`forceRefreshAndNotify()` 也不再为失败的首次发现广播，同时保留切号时的广播语义。新增回归测试复刻浏览器反馈环，验证 20 次读取 → 1 次探测 → 0 次广播。感谢 @Rey50 的分析与离线复现。
- **修复(运行时)：宿主事件循环被阻塞后，空闲看门狗不再误杀仍在输出的子进程。** libuv 的 timers 阶段先于 poll 阶段，看门狗到期时可能子进程已写入的 stdout/stderr 还排在管道里没被投递，于是被误判为超时；满并发 `npm test` 下这会让两项保活用例偶发失败、挡住发布门禁。现给一次短暂宽限（`WATCHDOG_GRACE_MS`，不超过本次运行的空闲预算），让排队数据重新喂狗；新增确定性测试主动阻塞事件循环并断言运行不超时。
- **修复(控制台)：「同步中」不再无限转圈——所有请求现在都有硬超时。**
  - 三个原因叠加：宿主路由都是裸的 `void (async () => …)()`（依赖抛错会变成未处理的 rejection，**HTTP 永远不响应**）；`refresh-quota` 要等 20s 的 `agy /usage` 子进程加若干 REST 调用才返回；而浏览器端写请求没有超时（只有 3s 的状态轮询有）。
  - `respond.ts` 新增 `runRoute()`，作为全部 23 条异步路由的统一守卫：抛错返回 500、超过 `ROUTE_TIMEOUT_MS` 挂起返回 504，`sendJson` 保证只写一次（超时的迟到响应不会二次写 head）。不再有逐路由重复的错误处理。
  - `refresh-quota` 立即返回 `pending: true`，刷新放到后台执行（按账号去重，并带独立超时，避免挂死的流水线永久挡住后续同步）。现有 3s 状态轮询会自动带出最新额度；提示文案改为「正在同步」而不是谎称「已刷新」。
  - 客户端 `postJson`/`getJson` 共用 `timedSignal()`，并有 `useBusyAction()` 兜底：任何 busy 状态都不会超过 `WRITE_TIMEOUT_MS + 5s`。所有超时常量集中在 `src/common/timeouts.ts`。
- **修复(模型)：模型与思考等级收敛为单一事实源——DSH 的模型列表现在与 agy 完全一致，且不再有重复定义。**
  - **`xhigh` 不再被当成独立模型。** agy 1.5.7 列出的是 `gemini-4-hydrogen-xhigh`，而旧的折叠逻辑只认识 `low/medium/high`，于是 DSH 里同时出现了 `Gemini 4 Hydrogen` 和 `Gemini 4 Hydrogen (XHigh)` 两个模型。档位词表现已取自 `agy --help`（`low|medium|high|xhigh|max`）并按**后缀长度降序**匹配：Hydrogen 就是**一个**模型、带四个档位，`xhigh` 显示为 **Extra**（与 agy 自己的菜单一致）。
  - **目录即 agy 目录。** 离线兜底阵容同步到 `agy models` 1.5.7（新增 `gemini-4-hydrogen`、`gemini-pro-orchestrator-g1-pro`；移除已下线的 Claude 4.6 线与 agy 标记为 *Unavailable* 的 `gemini-4-carbon`）。折叠后的条目也按 `agy models` 的原始顺序输出，Orchestrator 因此回到第三位而不是垫底。新增回归测试逐字回放 1.5.7 输出，并断言兜底阵容与真实发现结果完全一致。
  - **词表零冗余。** `src/common/reasoning.ts` 成为档位列表/显示名/后缀解析的唯一定义；`src/common/model-lineup.ts` 成为具体模型 id 的唯一出处。设置页“默认思考强度”按钮、翻译/生图档位下拉、模型显示 chips 与 `agy_ask` 帮助文本全部由实时目录派生——原来四处各自硬编码的 `low/medium/high` 已全部删除；目录里有 `xhigh`，下拉框就自动多出「Extra」。
  - `agy_ask`：写在模型词里的档位（如 `"gemini-4-hydrogen extra"`）现在会被识别为 `--effort`，不再被静默丢弃。
- **修复(发布)：发布遇瞬态故障会自动重试，并校验版本真的可用。**
  - 0.6.19/0.6.20 都建了 GitHub Release 却装不上：一次瞬态 `404 Not Found - PUT registry.npmjs.org` 直接打断 `npm publish`，且没有任何环节检查版本是否可读；0.6.21 用同一 token 几分钟后就成功了。
  - `scripts/publish-retry.mjs`：已发布则跳过（可重复运行）、只对瞬态错误退避重试、鉴权/版本类致命错误立即失败，发布成功后轮询 `npm view` 确认。registry 传播慢（实测 2–6 分钟）只告警不误判失败，canary 可用 `PUBLISH_STRICT_VERIFY=1` 严格化。
  - 8 项单测覆盖错误分类、重试/耗尽、致命快失败、幂等与发布后校验。
- **修复(测试)：加宽 watchdog 保活用例的计时余量。** 两项 `proxy-keychain` 用例在满并发下会被父进程事件循环饿死导致 800ms 误超时；它们是发布门禁，flaky 会挡住发版。现子进程活动长于 2000ms 空闲预算且语义不变；全量 1028/1028。

- **新功能：子代理活动实时流式呈现，本地文件链接直接在 DSH 原生右侧边栏打开。**
  - **子代理实时进度。** 新增 `src/features/subagent/tracker.ts`：运行期间跟随 agy 的 `brain/<会话ID>/.system_generated/` 目录树，自动发现每个 `subagents/*.json` 描述文件（含多层嵌套），并增量读取各专员的 `transcript.jsonl`；每次工具调用与每条规划里程碑都会产生一条 `stepKind: 'subagent'` 事件。40 分钟的委派不再只显示一张冻结的 `invoke_subagent` 卡片——思考区会实时显示专员正在读/改哪个文件、执行什么命令、生成哪张概念图。每条事件同时刷新空闲看门狗，因为专员在磁盘上写进度就是真实进展。
  - **增量读取。** 每次轮询只读取上次之后新增的字节，并缓存未写完的最后一行；再长的会话记录每跳只付一次小读取，而不是整篇重读重解析。
  - **失败不再静默。** 非预期的跟踪错误写入运行日志；正常抖动（行还没写完、文件被替换、读取被拒）保持安静。
  - **子代理卡片。** `invoke_subagent` 现在读取 agy 实际发送的扁平 `Role`/`TypeName` 参数，镜像卡片与客户端卡片都显示 `Subagent: DeepInvestigator (Deep Game Investigator)`；`toolStepBrief` 同步。
- **新功能：本地文件链接在 DSH 原生右侧边栏打开。**
  - Provider 在交给 DSH 渲染前把 `[label](file:///…)` 改写为纯本地路径（行号锚点保留为 DSH 已支持的 `#L…` 形式），于是交付件直接渲染成原生文件 chip，点击即打开右侧边栏，全程无需插件脚本。
  - 已经渲染成裸 `file://` 锚点的历史回复，由客户端扫描器接管点击：点击链接文字即通过 `ctx.sidebarRight.openResource` 打开同一个 `dsh-resource://file/session/<会话ID>/<路径>` 地址（不再挂额外胶囊——链接文字本身就是入口；`#L12` 锚点以 `params.line` 传递，工作区内路径按 `fileAddressFor` 的规则转为相对路径）。若当前配置没有任何预览类型能接收该地址（web/headless 配置），点击回退到系统打开，而不是谎报成功。
  - 打开不再依赖文件关联：`/plugins/agy-link/open` 现在能解析 `~` 路径、`#L12-L40` 锚点与 Antigravity 的 `brain/` 目录（已并入媒体检索根），`~/.dsh/agy-accounts/…` 下的交付件不再 404。
- **修复(Windows)：用系统现代默认程序打开本地文件。** 当 `.md` 关联指向一个已卸载的程序时，`cmd /c start` 会静默失败；现在优先用 PowerShell `Start-Process`（ShellExecute 路径，尊重用户当前选择，例如 VS Code），文本类文件再回退 `code`/`notepad`，最后回退到在资源管理器中定位，并把 `/select,<路径>` 作为 Explorer 期望的单个参数传入。
- **修复(测试)：Windows 下全量回归全绿。** 三处用例只重定向了 `HOME`，而 Windows 的 `os.homedir()` 读的是 `USERPROFILE`——现在两个都重定向（也避免误读开发者真实 token 文件）；一处路径断言把 `/` 前缀与 `path.join` 的结果比较；符号链接逃逸用例在不允许创建符号链接的环境下跳过。全量：1035/1035（1 项环境跳过）。

## 0.6.21 (2026-11-12)

### English

- **Fix(catalog, models): Strict real model discovery from `agy models` CLI, account-scoped catalog isolation & eliminated quota pollution.**
  - **Authoritative CLI Discovery**: Completely removed `acc.quotas` injection into runnable model catalogs. Quota buckets (such as `gemini-2.5-flash-thinking`, `gemini-3.8-flash-tiered`, and duplicate `Gemini 3.5 Flash Lite` entries returned by Google Cloud quota APIs) are strictly restricted to quota telemetry and never treated as runnable LLM models.
  - **Account-Scoped Catalog Isolation (`getModelsForAccount`)**: The DSH model picker and Settings panel ("Model visibility") now reflect strictly the active account's models discovered from `agy models`. Claude 4.6 and Claude 5.5 no longer cross-pollinate, and Argon is only shown on Argon-eligible accounts.
  - **Real-Time Account Switch Synchronization**: Switching accounts immediately resolves and refreshes the target account's catalog, updating both the picker and the settings panel with zero redundancy and no ghost models.

### 中文

- **修复(目录与模型)：严格从真实 `agy models` 提取模型列表、账号专属目录隔离与彻底根除配额分桶污染。**
  - **真实 CLI 权威探测**：彻底移除 `getAllKnownModels()` 中对 `acc.quotas` 配额分桶的合流读取。Google Cloud 配额接口返回的内部资源分桶（如 `gemini-2.5-flash-thinking`、`gemini-3.8-flash-tiered` 以及重复命名的 4 个 `Gemini 3.5 Flash Lite`）严格仅用于额度条展示，绝不再当作可运行 LLM 模型混入目录。
  - **账号专属目录隔离（`getModelsForAccount`）**：DSH 右下角模型选择器与设置面板“模型显示”直接绑定当前活动账号通过 `agy models` 真实探查到的模型列表。主账号（Claude 5.5 + Argon）与子账号（Claude 4.6，无 Argon）彻底实现互不污染，消除跨账号冗余。
  - **切账号即时同步**：切换活动账号时，立即在后台以新账号环境执行权威探测、写入账号专属缓存并即时触发 `notifyPicker()` 广播，实现毫秒级无缝刷新。

## 0.6.20 (2026-11-12)

### English

- **Major Architecture: Full-Repository Modular Monolith Refactoring (`refactor/modular-monolith`).**
  - **Zero Monolithic Files**: Refactored the entire codebase into 207 focused, decoupled modules. Every single source file now strictly obeys `<= 600` lines (empty ratchet list, 0 legacy overrides), with target functions `<= 120` lines.
  - **Acyclic Layered Domain Architecture**: Enforced strict unidirectional dependency rules via `scripts/check-architecture.mjs` (0 cyclic dependencies, 0 direction violations) across clearly separated layers:
    - `src/domain/`: Extracted slot state machines, leasing, atomic file locks, and pool administrative scheduling from the legacy monolithic `AccountPoolManager`.
    - `src/provider/`: Decomposed the multi-turn attempt loop into dedicated context assembly, retry policies, and DSH tool event mappers.
    - `src/runtime/`: Modularized agy process execution and SQLite DB trajectory parsing.
    - `src/features/`: Isolated autonomous agent features including the Image Agent, Translation Service, and Warmup Engine.
    - `src/transport/`: Modularized HTTP route handlers across 31 typed REST endpoints.
    - `src/client/`: Split the monolithic frontend bundle into standalone UI panels, toolview renderers, decisions, and compaction components.
  - **Two-Tier Test Suite (Aligned with academic-agent)**:
    - **Inner Loop (TDD Fast-Ring, 0.3s - 1.5s)**: Introduced `pnpm run test:fast` for lightning-fast incremental test execution targeted by Git diff or module keywords.
    - **Outer Loop (Full Regression Gate, 1018 Tests)**: Expanded the comprehensive test suite to 1,018 automated tests with 85%+ branch coverage, including JSDOM browser simulation, SSR DOM rendering fixtures, injectable CLI exit-code harnesses, and 100% route contract coverage.
- **Feat & Fix(client, media): Clickable local file links, native OS launching, and redesigned glassmorphic lightbox.**
  - **In-App Clickable Local Links**: Intercept clicks on `file://` and local relative links (`.png`, `.mp4`, `.md`, `.txt`, `.pdf`, etc.) in DSH chat, overcoming Chromium's `Not allowed to load local resource` restriction and relative URL 404 navigations. Clicking media opens the in-app Lightbox, while documents/code trigger the native host editor or file manager with instant Toast feedback.
  - **Video Streaming & Range 206 Support**: Added video MIME mappings (`.mp4`, `.webm`, `.mov`, `.mkv`) and HTTP 206 Partial Content Range streaming to `/plugins/agy-link/media`. Built-in Lightbox video player supports instant seeking and smooth scrubbing.
  - **Session-Aware Deep Media Resolution**: `resolveLocalMediaPath` dynamically inspects active DSH session working directories (`header.cwd`) and performs bounded recursive search (up to depth 3) across project folders, resolving deeply nested assets (e.g. `master_continuous/master_montage_6panel.png`) without 404 black screens.
  - **Host OS File Opener API**: Added `/plugins/agy-link/open` endpoint using native platform openers (`open` / `open -R` on macOS, `explorer` / `start` on Windows, `xdg-open` on Linux).
  - **Modern UI Redesign**: Replaced retro monospace/emoji controls with an Apple/Linear-style glassmorphism interface featuring a floating pill island toolbar, crisp vector SVG icons (Zoom, 1:1, Reveal in Finder, Open in App, Copy Path with checkmark animation, Close), and refined chat chips.
- **Feat(auth, catalog): Direct Token Import, Credential Auto-Healing & Dynamic Model Filtering (#102).**
  - **Direct Token Import**: Add accounts by directly pasting a `refresh_token` string or OAuth JSON document via CLI (`/agy import`), HTTP API, or Settings UI.
  - **Credential Auto-Healing**: Corrupted or missing credentials automatically restore from adjacent `.bak` backup files.
  - **Dynamic Model Scoping**: The model picker and status catalog dynamically synchronize on account switch, isolating Argon permissions per active account.

### 中文

- **重大架构重构：全仓模块化单体重构（`refactor/modular-monolith`）。**
  - **全仓彻底消除单体大文件**：全代码库拆解重构为 207 个高内聚、低耦合的独立模块。全量源文件严格恪守 `<= 600` 行预算红线（清空历史棘轮，0 遗留违规），目标函数严格 `<= 120` 行。
  - **无环分层领域架构**：通过 `scripts/check-architecture.mjs` 门禁实现单向依赖约束（0 循环依赖，0 越级调用），清晰划分六大层次：
    - `src/domain/`：从原重型 `AccountPoolManager` 中剥离出凭据槽状态机、租约管理、原子文件锁与号池调度管理；
    - `src/provider/`：将多轮请求循环解耦为上下文组装、重试策略与 DSH 原生工具事件映射管道；
    - `src/runtime/`：模块化底层 `agy` 进程执行与 SQLite 数据库轨迹提取；
    - `src/features/`：独立图像生成智能体、划词翻译服务与模型预热保活引擎；
    - `src/transport/`：模块化注册 31 个类型安全的 HTTP REST 接口；
    - `src/client/`：将庞大前端代码拆分为独立的设置面板、工具卡片渲染器、决策流与历史折叠组件。
  - **两级双环极速测试体系（对齐 academic-agent）**：
    - **内环（TDD 极速环，0.3s ~ 1.5s）**：引入 `pnpm run test:fast`，精准基于 Git 变更或关键字毫秒级执行关联单测，告别漫长等待；
    - **外环（全量回归门禁，1018 项测试）**：单测规模跃升至 1,018 项，分支覆盖率突破 85%+，涵盖 JSDOM 前端交互用例、SSR 渲染断言、CLI 退出码矩阵与全部 31 个 HTTP 路由边界测试。
- **功能与体验重构(客户端与媒体)：支持 DSH 对话内直接点击本地文件链接、视频播放、深度路径解析与全新现代化毛玻璃预览 UI。**
  - **DSH 对话内链接直接点击可用**：拦截 `file://` 与本地文件链接（`.png`、`.mp4`、`.md`、`.txt`、`.pdf`、代码文件等）的点击事件，彻底解决 Chromium 浏览器安全沙箱拦截 `file:///`（"Not allowed to load local resource"）或相对路径 404 导致的链接无法点击问题。点击媒体直接唤起应用内预览，点击文档/代码直接在系统默认编辑器中打开或在访达中定位，并带有全局 Toast 操作反馈。
  - **视频播放与 HTTP 206 Range 边下边播**：`/plugins/agy-link/media` 路由全面支持视频格式（`.mp4`、`.webm`、`.mov`、`.mkv`），并实现 HTTP 206 Partial Content Range 分段传输，支持进度条任意时间点平滑拖拽即时播放。
  - **会话工作区动态感知与 3 层嵌套有界检索**：`resolveLocalMediaPath` 现自动采集 DSH 各活动会话工作目录（`header.cwd`）与常用工作区，支持最多 3 层深度的有界递归匹配，毫秒级定位深层嵌套产物（如 `master_continuous/master_montage_6panel.png` 与 `eren_rumbling_master_78s.mp4`），彻底根除 404 黑屏。
  - **本地系统打开与定位接口**：新增 `/plugins/agy-link/open` 路由，调用系统原生指令（macOS `open` / `open -R`、Windows `explorer` / `start`、Linux `xdg-open`）即时打开文件或在访达中显示。
  - **现代化毛玻璃预览重构**：全面重构 Lightbox 预览与链接胶囊样式，采用 Apple / Linear 风格高透毛玻璃与顶部悬浮药丸工具栏，搭配纯正矢量 SVG 图标（放大、缩小、1:1 复位、访达定位、系统打开、复制路径打勾动画、ESC 关闭），彻底替换粗糙的旧式文本按钮，并提供操作反馈 Toast 浮层。
- **新增(认证与目录)：支持直接导入 Refresh Token / OAuth JSON 快捷登录与凭据备份自愈（#102）。**
  - **Token 直接导入**：支持直接粘贴 `refresh_token` 字符串或 OAuth JSON 凭据导入账号。提供 CLI 命令（`/agy import <token> [别名]` 与 `/agy import-token`）、HTTP API 接口（`POST /plugins/agy-link/pool/import`）以及设置面板（"Token 导入" 选项卡）。系统自动换取 Token、验证 Google 身份并就地更新或创建账号，并即时拉取额度。
  - **凭据文件自愈修复**：当凭据文件缺失、截断或损坏时，自动从同目录 `.bak` 备份文件中恢复；启动自检中自动为凭据完整有效的账号清除误标的 `authRequired` 异常标记。
  - **切号动态同步模型列表与权限**：切换活动账号时即时依据新账号权限动态过滤可用模型列表，无 Argon 权限的账号不再在当前状态中残留展示不可用模型；切到不支持 Argon 的账号时自动清理过期的 Argon 活动指针。

## 0.6.19 (2026-11-12)

### English

- **Feat(auth): import accounts directly via refresh token or OAuth JSON document; auto-heal credentials from backup (#102).**
  - **Direct token import**: Added support for adding accounts by directly pasting a `refresh_token` string or token JSON payload. Available via CLI (`/agy import <token> [alias]`), HTTP API (`POST /plugins/agy-link/pool/import`), and the Settings UI ("Token" tab in the Add Account section). Token is exchanged, identity is verified, and the account is added or updated in place with full quota discovery.
  - **Credential auto-healing**: When an account's credential file is missing or corrupted/truncated, it is automatically restored from the adjacent `.bak` backup file. Boot hygiene clears any false `authRequired` state when credentials are restored or valid.
- **Fix(catalog): dynamically scope model picker and status catalog to the active account on switches.**
  - When switching active accounts, model capabilities are re-evaluated immediately so models without permission (e.g. Argon on standard accounts) are properly filtered out of catalog status.
  - Selecting an account without Argon automatically clears obsolete Argon active account pointers.

### 中文

- **新增(auth)：支持直接导入 Refresh Token / OAuth JSON 快捷登录与凭据备份自愈（#102）。**
  - **Token 直接导入**：支持直接粘贴 `refresh_token` 字符串或 OAuth JSON 凭据导入账号。提供 CLI 命令（`/agy import <token> [别名]` 与 `/agy import-token`）、HTTP API 接口（`POST /plugins/agy-link/pool/import`）以及设置面板（"Token 导入" 选项卡）。系统自动换取 Token、验证 Google 身份并就地更新或创建账号，并即时拉取额度。
  - **凭据文件自愈修复**：当凭据文件缺失、截断或损坏时，自动从同目录 `.bak` 备份文件中恢复；启动自检中自动为凭据完整有效的账号清除误标的 `authRequired` 异常标记。
- **修复(目录)：切号时动态同步模型列表与权限状态。**
  - 切换活动账号时即时依据新账号权限动态过滤可用模型列表，无 Argon 权限的账号不再在当前状态中残留展示不可用模型；切到不支持 Argon 的账号时自动清理过期的 Argon 活动指针。

## 0.6.18 (2026-11-11)

### English

- **Fix(catalog): the model picker shows the pool-wide model set, and dispatch routes Argon to an account that actually has it.** (thanks @Ronnoc, #95)
  - The picker now exposes the **union** of models across enabled accounts (fallback + discovered + quota-reported), so Argon is visible whenever *some* account in the pool can serve it — not only when the currently active account can. Listing stays synchronous and side-effect-free (no probing).
  - **Model resolution is pure again**: an earlier revision switched the active account inside `resolveModel()`; that now happens only at turn dispatch, so rendering the picker or inspecting a model can never rewrite `lastActiveAccountId`.
  - Eligibility gained an explicit `unsupported` reason (distinct from `quota`/`cooldown`): when no enabled account has access to the family, the error says so and the hint no longer suggests a quota fix. Argon requests route via family eligibility (accounts without Argon are `unsupported` for that family).

### 中文

- **修复(目录)：模型选单展示号池全集，Argon 请求路由到真正具备权限的账号。**（感谢 @Ronnoc，#95）
  - 选单合并所有启用账号的模型（回退 + 发现 + 配额上报），只要池中有账号支持 Argon 就可见；列举仍为同步、无副作用（不探测）。
  - **模型解析恢复纯读**：早期修订在 `resolveModel()` 里切换活动账号，现只在**请求派发**时切换，渲染选单/查看模型不会再改 `lastActiveAccountId`。
  - 资格判定新增 `unsupported` 原因（区别于 `quota`/`cooldown`）：全池都无该族权限时错误会明确说明，提示也不再误导为配额问题；Argon 请求按族资格路由。

## 0.6.17 (2026-11-11)

### English

- **Feat(auth): reauthenticate an existing pool account in place — `/agy auth <id|alias|email>`, final result via `/agy auth-status`.** (thanks @Ronnoc, #96)
  - When a secondary account's stored credential is missing or invalid, you no longer have to remove and recreate it (losing its configuration and local state): the browser flow writes into a staging slot, verifies the Google identity, and only then **atomically** moves the new token into that account's isolated `.gemini/antigravity-cli` dir (mode 0600).
  - Identity checks before the swap: the account must be isolated (not the system-HOME primary), the verified email must match the account's recorded email when one exists, and no **other** pool account may already own that email. Missing email, missing refresh token or a mismatched/duplicate identity aborts with `identity_unverified` / `identity_mismatch` and leaves the old credential untouched.
  - The flow is stale-safe (a superseded flow never writes), clears `authRequired`, records the address, and refreshes that account's quota. No credential value is ever printed.

### 中文

- **新增(auth)：原地重登已有账号——`/agy auth <ID|别名|邮箱>`，最终结果用 `/agy auth-status` 查看。**（感谢 @Ronnoc，#96）
  - 副账号凭据缺失/失效时，不必再「删除后重建」（会丢配置与本地状态）：浏览器流程先写入 staging 槽位并校验 Google 身份，再把新 token **原子地** rename 到该账号独立的 `.gemini/antigravity-cli`（0600 权限）。
  - 替换前的身份校验：必须是隔离账号（不是 system-HOME 主账号）；已记录邮箱的账号要求邮箱一致；同一邮箱不得属于池中**其他**账号。缺邮箱/缺 refresh token/身份不符或重复 → `identity_unverified` / `identity_mismatch`，旧凭据保持不动。
  - 流程具备「旧流程不写盘」的过期保护，成功后清除 `authRequired`、记录邮箱并刷新该账号配额；任何输出都不打印凭据值。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.16...v0.6.17

## 0.6.16 (2026-11-10)

### English

- **Feat(image): headless image generation as a CLI (`dsh-agy-image`) that reuses the real `AgyAdapter` — no new HTTP API.**
  - The CLI instantiates the plugin's own `AgyAdapter` with a new `purpose:'image'` route, so account selection, quota cooldown/rotation, proxy, failure classification and the `--effort`-refusal replay are the same code path a normal turn uses. A region/quota refusal rotates the pool and the retry lands on the next account (verified live: the primary was region-refused, a proxied account generated the image).
  - The adapter sends the caller's bridge prompt verbatim (`agyImagePrompt`), is not forced into plan mode (the tool writes an artifact), and hands raw agy events back through `agyOnEvent` / `agyOnAccount` so the service can locate `brain/<conversation_id>/`.
  - The bridge prompt pins `Prompt` / `ImageName` / `AspectRatio` / `ImagePaths` and asks for `IMAGE_PATH=` / `IMAGE_ERROR=`. Success is accepted only after magic-byte sniff (PNG/JPEG/WebP/GIF/BMP), dimension parsing, `imageMaxBytes` and a 3% aspect-ratio check.
  - `--json` exposes `{ok, path, mime, width, height, aspectRatio, bytes, accountId?, conversationId?}` plus stable failure codes. Config: `imageModel` / `imageEffort` / `imageTimeoutMs` / `imageMaxBytes` / `imageOutputDir` / `imageRetries`.

- **Docs/UI: one README per language, a single configuration source, and a Settings row for image generation.**
  - `README.md` is now Chinese-only; the duplicated English half moved to `docs/README.en.md` (fully rewritten, including image generation). Stale `docs/README.es.md` / `docs/README.pt-BR.md` were removed, and historical process docs moved under `docs/archive/`.
  - The configuration table is no longer duplicated in the README — `docs/CONFIGURATION.md` is the only copy.
  - Settings → Antigravity now shows an **Image generation** row: model/effort dropdowns (`imageModel` / `imageEffort`) plus a copyable `dsh-agy-image` command. It documents the CLI instead of pretending to run it in-page.

- **Fix(translate): the per-reply "translate" button now explains the message you actually clicked — and the translation is faster and much more colloquial.**
  - `translateMessage` resolved the clicked message to its *turn* and then translated that turn's **last** answer. A turn often holds a preamble plus the real answer, so clicking message A could show a translation of message B. It now translates the clicked message by `messageId` (own text, own anchor seq).
  - Dedupe is message-scoped: `findTranslationRecord` accepts a `messageId`, so siblings in one turn can each have their own card and clicking B never returns A's stored translation. Records written before `messageId` existed remain a fallback only while the turn has no message-scoped record at all.
  - Default thinking effort drops from `high` to `medium`: on real agy the same 964-char reply takes **low ≈ 12s / medium ≈ 33s / high ≈ 45s** (≈9s is agy's own startup), and high-effort output also reads like a formal report. Switch to `low` in Settings for ~12s, or `high` when rigour matters.
  - Prompt rewritten around "这一条回复": plain spoken Chinese, no report headings/bullets, no 书面 connectors, terms unpacked — and **keep the real content volume** (the old "挑重点" hint is gone; long sources are told to finish the walk-through instead of compressing).
  - `sessionDigest` is now one pass instead of rescanning the whole log per turn (O(n²) → O(n)); chunked translations join with a blank line instead of a `---` divider.

### 中文

- **新增(生图)：headless 生图 CLI（`dsh-agy-image`），直接复用真实 `AgyAdapter`——不新增 HTTP API。**
  - CLI 用插件自己的 `AgyAdapter` 新增 `purpose:'image'` 通道：选号、额度冷却/换号、代理、失败分类、`--effort` 被拒重放，全部与真实对话同一套代码。地区/额度拒绝会前移号池指针，重试落到下一个账号（实测：主号被地区拒绝 → 自动落到代理账号成功出图）。
  - Adapter 原样发送调用方的桥接提示词（`agyImagePrompt`），不强制 plan 模式（工具要写 artifact），并通过 `agyOnEvent` / `agyOnAccount` 把 agy 原始事件与账号 HOME 交回服务层，用于定位 `brain/<conversation_id>/`。
  - 提示词固定 `Prompt` / `ImageName` / `AspectRatio` / `ImagePaths`，要求回 `IMAGE_PATH=` / `IMAGE_ERROR=`；成功必须通过魔数识别（PNG/JPEG/WebP/GIF/BMP）、宽高解析、`imageMaxBytes` 与 3% 比例核对。
  - `--json` 返回 `{ok, path, mime, width, height, aspectRatio, bytes, accountId?, conversationId?}`，失败带稳定 `code`。配置：`imageModel` / `imageEffort` / `imageTimeoutMs` / `imageMaxBytes` / `imageOutputDir` / `imageRetries`。

- **文档/UI：每种语言只留一份 README，配置只维护一份，设置页新增「生图」一行。**
  - `README.md` 现在只保留中文；重复的英文半边移到 `docs/README.en.md`（完整重写，含生图）。删除过时的 `docs/README.es.md` / `docs/README.pt-BR.md`，历史过程文档移到 `docs/archive/`。
  - README 不再重复配置表 —— `docs/CONFIGURATION.md` 是唯一副本。
  - 设置 → Antigravity 新增「生图」行：模型/思考档下拉框（`imageModel` / `imageEffort`）+ 可复制的 `dsh-agy-image` 命令；只展示 CLI，不假装页面内能直接跑。

- **修复(翻译)：每条回复的「译成人话」按钮现在翻的就是你点的那一条，并且更快、更口语。**
  - `translateMessage` 原来先把消息映射到所属回合，再翻该回合的**最后一条**答复。一个回合里常常先有一段说明、后面才是真正的答复，所以点 A 可能拿到 B 的译文。现在按 `messageId` 精确翻译被点的那条（用它自己的正文和锚点 seq）。
  - 去重改成消息级：`findTranslationRecord` 接受 `messageId`，同一回合的 A/B 各自可以有卡片，点 B 不会命中 A 的旧译文；没有 `messageId` 的历史记录只在该回合完全没有消息级记录时兜底。
  - 默认思考档从 `high` 降到 `medium`：真实 agy 上同一段 964 字回复实测 **low ≈ 12s / medium ≈ 33s / high ≈ 45s**（其中约 9s 是 agy 启动开销），且 high 的译文更像正式报告。想更快可在设置里切 `low`（≈12s），需要更严谨再切 `high`。
  - 提示词围绕「这一条回复」重写：大白话、短句、不要标题/分点/报告腔、不要「首先 / 其次 / 综上 / 因此」这类书面词、术语先用日常说法解释；同时**保留实际内容量**（删掉了旧的「挑重点」提示，长原文改为要求按顺序讲完，而不是压成结论）。
  - `sessionDigest` 改为单次遍历（原来每个回合都重扫全量事件，O(n²)）；多块翻译之间改用空行连接，不再插入 `---` 分隔线。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.15...v0.6.16

## 0.6.15 (2026-11-10)

### English

- **Fix(catalog): `listModels()` is side-effect free — the `agy models` feedback loop is gone (no more 100% CPU / fan spin / UI flashing).**
  - `listModels()` kicked off `catalog.refreshIfNeeded()`, and a refresh that discovered models emits `llm/adapters-updated` — which makes DSH call `listModels()` again. Each round could spawn `agy models`, producing a self-sustaining probe loop until the TTL happened to suppress it (and for an account with no cached catalog the TTL guards were skipped entirely).
  - Listing is now pure: it reads the cached catalog only. Freshness is owned by the startup probe, a new **30-minute periodic TTL refresh** (one probe per window at most), account switches (`forceRefreshAndNotify`) and the explicit `/agy` refresh paths.
  - Test asserts two consecutive `listModels()` calls spawn zero discovery processes even with a zero TTL.

### 中文

- **修复(catalog)：`listModels()` 无副作用——`agy models` 反馈循环消失（不再 100% CPU / 风扇狂转 / UI 闪烁）。**
  - 原实现里 `listModels()` 会触发 `catalog.refreshIfNeeded()`，而刷新发现新模型时会发 `llm/adapters-updated`，DSH 收到后又调用 `listModels()`——每轮都可能 spawn `agy models`，形成自维持的探测循环（对「尚无缓存目录」的账号更是完全跳过 TTL 守卫）。
  - 现在列举是纯读缓存；新鲜度由启动探测、新增的**每 30 分钟 TTL 刷新**（每窗口最多一次探测）、切换账号（`forceRefreshAndNotify`）与显式 `/agy` 刷新负责。
  - 测试断言：即使 TTL=0，连续两次 `listModels()` 也不会 spawn 任何探测进程。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.14...v0.6.15

## 0.6.14 (2026-11-10)

### English

- **Feat(stability): optional `maxTurnMinutes` wall-clock cap — a self-driving turn can no longer run unbounded (issue #92).**
  - The idle watchdog is re-armed by every output line, so an agy turn that keeps emitting events (async `task-xxxx` receipts, tool chatter) never trips it: `longToolIdleMinutes` (default 240) only bounds *silence*. A new `maxTurnMinutes` bounds the whole turn regardless of activity; when it fires the runner kills the agy process tree (SIGTERM group → SIGKILL escalation, `taskkill /T /F` on Windows) and the turn fails with a resumable `maxTurnMinutes` error.
  - Default `0` = **off**, so behaviour is unchanged until you opt in (e.g. `DSH_AGY_MAX_TURN_MINUTES=60` for exploratory sessions). Env + config key, README/CONFIGURATION rows, and tests for the cap and the config precedence.

### 中文

- **新增(稳定性)：可选 `maxTurnMinutes` 墙钟上限——自驱动轮次不再可能无限运行（issue #92）。**
  - 空闲看门狗会被每一行输出重置，所以「持续有输出」的 agy 轮次（异步 `task-xxxx` 回执、工具碎碎念）永远不会触发；`longToolIdleMinutes`（默认 240）只约束**静默**。新增 `maxTurnMinutes` 约束整轮墙钟，触发时 runner 会杀掉 agy 进程树（组 `SIGTERM`→`SIGKILL`，Windows `taskkill /T /F`），并返回可续跑的 `maxTurnMinutes` 错误。
  - 默认 `0` = **关闭**，不改变现有行为；需要时显式开启（如排障类会话设 `DSH_AGY_MAX_TURN_MINUTES=60`）。含 env + 配置键、README/CONFIGURATION 说明，以及上限与配置优先级的测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.13...v0.6.14

## 0.6.13 (2026-11-10)

### English

- **Fix(models/warmup): follow the 5.5 migration everywhere — no shipped default points at the retired Claude 4.6 any more.**
  - Found during the 5-day architecture review: after 0.6.11/0.6.12 moved the catalog to Claude 5.5, four places still pinned 4.6 — the `warmupModels` config default (`types.ts`), the warmup family fallback and its internal default list (`warmup.ts`), and the cross-family failover map (`adapter.ts`). With 4.6 retired upstream, an auto-warmup probe or a family failover could therefore target a model that no longer exists.
  - All four now use `claude-sonnet-5-5`; legacy accounts still get their own 4.6 picked from `quotas.anthropic.models` first (per-account resolution from #88), so nothing regresses for older plans.
  - Bare name aliases (`claude-sonnet`, `claude-opus`) now resolve to the 5.5 line, while explicit `claude-*-4.x` names keep resolving to 4.6 (legacy sessions untouched).
  - Tests: warmup default + anthropic fallback + alias resolution; README/CONFIGURATION warmup rows and the `/tsl` example updated.

### 中文

- **修复(models/warmup)：处处跟上 5.5 迁移——不再有任何出厂默认指向已下线的 Claude 4.6。**
  - 5 天架构 review 发现：0.6.11/0.6.12 把目录迁到 Claude 5.5 后，仍有四处钉着 4.6——`warmupModels` 配置默认值（`types.ts`）、预热族回退与内部默认列表（`warmup.ts`）、跨族失败转移映射（`adapter.ts`）。4.6 上游已退役，自动预热或跨族回退可能打到一个不存在的模型。
  - 四处统一改为 `claude-sonnet-5-5`；旧账号仍会**优先**从 `quotas.anthropic.models` 里取自己的 4.6（#88 的按账号解析），不会回退。
  - 裸名别名（`claude-sonnet`、`claude-opus`）解析到 5.5 世代；显式 `claude-*-4.x` 仍解析到 4.6（不影响历史会话）。
  - 测试：预热默认值、anthropic 回退、别名解析；README/CONFIGURATION 的预热行与 `/tsl` 示例同步更新。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.12...v0.6.13

## 0.6.12 (2026-11-09)

### English

- **Fix(models): enable reasoning effort for Claude 5.5 — verified against agy 1.5.3.**
  - `agy models` lists Claude 5.5 only as tiered slugs (`claude-sonnet-5-5-low/medium/high`), and agy **rejects a tiered slug combined with `--effort`** (`--model claude-sonnet-5-5-low conflicts with --effort=high`), while the **base slug accepts it** (`--model claude-sonnet-5-5 --effort high` → works).
  - Therefore the catalog now folds the Claude 5.5 tiers into one entry with `efforts: low|medium|high`, `resolveModelSlug()` strips a tiered Claude 5.5 slug back to its base (so a stored tiered id can never collide with the flag), and `buildArgs` passes `--effort` for a base Claude 5.5 model.
  - Claude 4.6 keeps its documented no-effort behaviour (it is no longer in the live catalog, and was not verified).

### 中文

- **修复(models)：Claude 5.5 支持推理档位 —— 已用本机 agy 1.5.3 实测确认。**
  - `agy models` 只列出带档位的 slug（`claude-sonnet-5-5-low/medium/high`），而 agy 对「带档位 slug + `--effort`」会直接报冲突（`--model claude-sonnet-5-5-low conflicts with --effort=high`），**base slug 则接受**（`--model claude-sonnet-5-5 --effort high` 正常返回）。
  - 因此目录把 5.5 的档位折叠为一个条目（`efforts: low|medium|high`）；`resolveModelSlug()` 会把带档位的 5.5 slug 还原成 base（避免与 `--effort` 冲突）；`buildArgs` 对 base 的 Claude 5.5 传 `--effort`。
  - Claude 4.6 维持原有「不传 effort」行为（已不在在线目录，也未验证）。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.11...v0.6.12

## 0.6.11 (2026-11-09)

### English

- **Fix(models): drop the retired Gemini 3.5/3.6/3.7 fallback rows and add the current Claude 5.5 line-up.**
  - Those Gemini models are gone upstream (maintainer-confirmed 2026-11-09), so the fallback catalog no longer advertises models the backend cannot serve. `claude-sonnet-5-5` and `claude-opus-5-5` are added next to the 4.6 entries.
  - The 5.5 entries deliberately carry **no effort tiers** yet: until agy's `--effort` support for Claude is verified, advertising tiers would show levels the adapter cannot pass. When that is confirmed, add `efforts` and extend `isEffortCapable` together.
  - Why this matters: the live catalog comes from `agy models`, but the fallback list is what the picker shows when that command cannot run (signed out / offline) — a stale entry there produces a model that fails on selection.

### 中文

- **修复(models)：移除已下线的 Gemini 3.5/3.6/3.7 回退项，补上当前 Claude 5.5 阵容。**
  - 这几个 Gemini 模型上游已下线（维护者 2026-11-09 确认），回退目录不再列出后端无法提供的模型；`claude-sonnet-5-5`、`claude-opus-5-5` 与 4.6 并列。
  - 5.5 条目**暂不声明 effort 档位**：agy 对 Claude 的 `--effort` 支持尚未验证，声明了只会显示实际传不下去的档位；确认后再同步加 `efforts` 与 `isEffortCapable`。
  - 影响面：在线目录来自 `agy models`，但 `agy models` 不可用时（未登录/离线）选择器显示的就是这份回退目录——残留的旧条目会给出一个一选就失败的模型。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.10...v0.6.11

## 0.6.10 (2026-11-09)

### English

- **Fix(client): the account console is readable again — full email addresses, pre-compaction sizing (reverts the density part of #81).**
  - #81 capped the email badge at `maxWidth: 135px`, so real addresses rendered as `q98646558@gm`, and shrank every card/row (`8px 10px` cards, 10.5–11px quota type, 6px bars, 2px 6px badges) — the panel felt visibly smaller than before. The compaction is reverted; cards are back to `10px 14px` / `8px` gaps and the quota rows to 11.5px type.
  - The two good parts of #81 are kept in a non-shrinking form: the reset/cooldown cluster now has a **fixed 150px width** (bars share identical start/end X — no jagged staircase) and status badges carry `whiteSpace: nowrap` + `flexShrink: 0` (中文 labels no longer wrap character-by-character).
  - New `test/client-account-card-style.test.ts` guards all three: no fixed email width cap, roomy card density, aligned-and-readable quota rows.

### 中文

- **修复(client)：账号控制台恢复可读——邮箱完整显示、尺寸回到压缩前（回退 #81 的「紧凑化」部分）。**
  - #81 给邮箱徽章加了 `maxWidth: 135px`，真实地址被截成 `q98646558@gm`；同时把每张卡片/每行都压小（卡片 `8px 10px`、额度字号 10.5–11px、进度条 6px、徽章 `2px 6px`），整体观感明显变小。现回退：卡片恢复 `10px 14px` / `8px` 间距，额度行字号回到 11.5px。
  - 保留 #81 两个**不靠压缩**的改进：右侧「重置/冷却」簇固定 **150px** 宽（所有进度条起止 X 一致，不再呈阶梯状）；状态徽章加 `whiteSpace: nowrap` + `flexShrink: 0`（`冷却中` 不再逐字换行）。
  - 新增 `test/client-account-card-style.test.ts` 守住三点：邮箱不再有固定宽度上限、卡片密度恢复、额度行对齐且字号不缩。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.9...v0.6.10

## 0.6.9 (2026-11-09)

### English

- **Fix(pool): `pool.json` can no longer be torn by two writers, and a corrupt file recovers from a last-good snapshot instead of emptying the pool (issue #90).**
  - Persists used a single fixed `.pool.json.tmp`, so two host processes writing at once could overwrite/truncate each other and leave a half-written file that `load()` could only discard — the UI then showed an empty account pool. Writes now go through a tmp name unique per writer (pid + random), a JSON round-trip validation, and `rename` with retries.
  - Every successful persist also refreshes `pool.json.last-good`. If the primary file is unparsable, `load()` keeps the forensic `pool.json.corrupt-<ts>` copy **and** restores the last-good snapshot (`recoveredFromLastGood` is observable for diagnostics) before falling back to defaults.

### 中文

- **修复(pool)：两个写者同时持久化不再撕裂 `pool.json`，损坏时会从 last-good 快照恢复而不是把账号池清空（issue #90）。**
  - 持久化过去固定用 `.pool.json.tmp`，两个宿主进程同时写会互相覆盖/截断，留下半截文件，`load()` 只能丢弃——UI 表现为「账号全没了」。现在写入改为**每写者唯一**的 tmp 名（pid + 随机）、写后 JSON 往返校验、`rename` 重试。
  - 每次成功持久化同时刷新 `pool.json.last-good`；主文件无法解析时，`load()` 先保留 `pool.json.corrupt-<ts>` 取证副本，**再**恢复 last-good 快照（`recoveredFromLastGood` 可供诊断），两者都失败才回落默认池。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.8...v0.6.9

## 0.6.8 (2026-11-08)

### English

- **Fix(warmup): the 7-day warmup no longer freezes on a floating post-reset window, and probes use models each account actually has.** (thanks @Ronnoc, #88)
  - After an upstream weekly reset (or for an account with zero usage), Google returns a floating `resetTime = now + 7 days` with no `description`. The old trigger only fired at `now >= resetTs - 60s`, so those accounts were never probed and the weekly timer floated at "7d 0h" forever. A probe now also fires when `remainingMs >= 6 days`, and the cooldown key is deterministic (`identity:family:weekly`) so a floating reset can no longer invalidate it.
  - Argon is exposed with effort tiers; probing the bare `gemini-4-argon` got a 404. It maps to `gemini-4-argon-low`, and when the account's quota row lists Argon models the low tier is picked from it.
  - Accounts differ in which Claude generation they can use (legacy `claude-sonnet-4-6` vs migrated `claude-sonnet-5-5-*`). The probe model is now chosen per account from `quotas.anthropic.models` (monitored pick → any Sonnet low/medium → any Sonnet → any Claude), instead of a global `claude-sonnet-4-6`.

### 中文

- **修复(warmup)：7 天预热不再卡在「重置后的浮动窗口」，且探测模型按账号实际可用选择。**（感谢 @Ronnoc，#88）
  - 上游周额度重置后（或本周期零使用），Google 返回浮动的 `resetTime = now + 7 天` 且无 `description`；旧逻辑只在 `now >= resetTs - 60s` 时触发，于是这些账号永远不被探活，周计时器一直显示浮动「7d 0h」。现在 `remainingMs >= 6 天` 也会触发，且冷却键固定为 `identity:family:weekly`，浮动 reset 不会再让它失效。
  - Argon 上游按思考档位暴露模型，直接探测 `gemini-4-argon` 会 404；现映射到 `gemini-4-argon-low`，并优先从该账号的配额模型列表里取 low 档。
  - 不同账号可用的 Claude 代际不同（旧账号 `claude-sonnet-4-6`，迁移账号 `claude-sonnet-5-5-*`）；探测模型改为按 `quotas.anthropic.models` **逐账号**选择（monitored 命中 → 任意 Sonnet low/medium → 任意 Sonnet → 任意 Claude），不再全局写死 `claude-sonnet-4-6`。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.7...v0.6.8

## 0.6.7 (2026-11-08)

### English

- **Fix(config): the model context window and output cap are set via env, so a 256K model stops showing as 1M (issue #83).**
  - `contextWindowDefault` / `maxTokensDefault` drive DSH's per-model `context.contextWindow` — and therefore the "context used %" tooltip — but agy's model list carries no window, and neither key was exposed through an env var or the settings UI. A user whose model is really 262 144 tokens could only see the 1 048 576 default.
  - `DSH_AGY_CONTEXT_WINDOW` and `DSH_AGY_MAX_TOKENS` now override them (positive integers only; invalid values fall back), with README rows in 中文 and English.

### 中文

- **修复(config)：模型上下文窗口与输出上限可用环境变量设置，256K 模型不再显示成 1M（issue #83）。**
  - `contextWindowDefault` / `maxTokensDefault` 决定上报给 DSH 的每模型 `context.contextWindow`（也就是「上下文已用 %」浮层），但 agy 的模型列表不上报窗口，且这两个键此前既没有环境变量也没有设置面板入口——真实窗口是 262144 的用户只能看到 1048576 的默认值。
  - 现支持 `DSH_AGY_CONTEXT_WINDOW` / `DSH_AGY_MAX_TOKENS`（仅接受正整数，非法值回落），并在中英 README 配置表中补充说明。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.6...v0.6.7

## 0.6.6 (2026-11-08)

### English

- **Docs: document the DSH 0.2.2 boot failure seen on 0.4.99 and the upgrade path (issue #86).**
  - Users still on 0.4.99 (and earlier) can hit `web boot: 1 entry did not activate` with `locale "es" is already registered` after upgrading to DSH 0.2.2-rc.1: that client called `locale.addLanguage` unconditionally, and the host may have registered `es`/`pt-BR` first. Idempotent registration landed in **0.5.5** (#70/`31c99c1`), so the fix is an upgrade to ≥ 0.5.5; both FAQs now say so, in 中文 and English, together with the disable-plugin workaround.

### 中文

- **文档：记录 0.4.99 在 DSH 0.2.2 下的启动失败与升级路径（issue #86）。**
  - 仍在使用 0.4.99（及更早）的用户升级到 DSH 0.2.2-rc.1 后可能遇到 `web boot: 1 entry did not activate` 与 `locale "es" is already registered`：旧客户端无条件调用 `locale.addLanguage`，而宿主可能已先注册 `es`/`pt-BR`。幂等注册已在 **0.5.5**（#70/`31c99c1`）落地，升级到 ≥ 0.5.5 即可；中英 FAQ 均已补充该说明与「临时禁用插件」的兜底。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.5...v0.6.6

## 0.6.5 (2026-11-07)

### English

- **Fix(mcp-bridge): bridged calls work again on DSH 0.2.2 — send the batch shape and unwrap its result (issue #84).** (thanks @hjwsm1989, #85)
  - DSH 0.2.2 changed `tools.execute()` from a single call to a batch (`{ calls, signal, agent }`), so the 0.2.1-shaped payload made `executeToolBatch()` read `input.calls` as `undefined` and **every** bridged call died with `ToolBatchExecutionError` before dispatch (whole reverse-MCP surface, including `agent_teams_*`, unusable). The bridge now sends both shapes — 0.2.1 ignores `calls`, 0.2.2 ignores the extra fields — and `settledToolResult()` unwraps `results[0].result` (matched by call id) while passing a 0.2.1 single result through untouched.
  - Hardening on merge: the PTC nested-dispatch `parent` token from #66 is restored, but only for a PTC surface (`run_code` visible), so 0.2.1 PTC keeps working while native calls never carry it (0.2.2 gates PTC on the execution source).

### 中文

- **修复(mcp-bridge)：DSH 0.2.2 下桥接调用恢复可用——发送批量形状并解包结果（issue #84）。**（感谢 @hjwsm1989，#85）
  - DSH 0.2.2 把 `tools.execute()` 从单次调用改成批量（`{ calls, signal, agent }`），旧的 0.2.1 形状让 `executeToolBatch()` 读到 `undefined` 的 `input.calls`，于是**所有**桥接调用在派发前就 `ToolBatchExecutionError`（整套反向 MCP 面，含 `agent_teams_*`，全部不可用）。现同时发送两种形状（0.2.1 忽略 `calls`，0.2.2 忽略多余字段），并用 `settledToolResult()` 按 call id 解包 `results[0].result`，0.2.1 的单结果原样透传。
  - 合并时加固：恢复 #66 的 PTC 嵌套派发 `parent` 令牌，但**仅在检测到 PTC 面**（可见 `run_code`）时携带，使 0.2.1 的 PTC 继续可用，而 native 调用永不携带（0.2.2 以执行源判定 PTC）。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.4...v0.6.5

## 0.6.4 (2026-11-07)

### English

- **Fix(goal): a completed goal is no longer re-completed on every later turn, and synthetic call ids are unique (issue #80).** (thanks @hjwsm1989, #82)
  - `detectGoalContext()` scanned the whole history, so markers from an already completed goal still matched a brand-new human turn; the adapter then emitted a synthetic `update_goal(complete)` whose call id was deterministic (`…-<goalId>-<revision>`). Nine identical `tool_call` ids piled up in the transcript — harmless on the agy route (it never serializes the transcript) but an immediate, permanent `400 Duplicate 'call_id'` after switching to an HTTP provider.
  - The scan now stops at the newest genuine human message; a new `resolveGoalContext(messages, live)` makes the live goal view authoritative (`live === null` → never synthesize a completion; `undefined` → history fallback for older hosts); and each emission mints a unique id (`…-<time36>-<seq36>`). The `sessionGoal()` log fallback no longer returns a completed/blocked goal.

- **Fix(client): compact the account modal and align the quota progress bars.** (thanks @Ronnoc, #81)
  - 4+ accounts now fit without truncating the fourth card (`max-height: min(88vh, 880px)`, tighter card padding/margins); the left window-label column is a fixed 64px so every progress bar starts/ends on the same X; status badges are `nowrap`/`flexShrink: 0` so `冷却中` no longer wraps character-by-character.

### 中文

- **修复(goal)：已完成的目标不再在后续每轮重复完成，合成 call id 也保证唯一（issue #80）。**（感谢 @hjwsm1989，#82）
  - `detectGoalContext()` 扫描整段历史，已完成目标的标记仍会匹配到新的用户轮次，适配器因此反复发出 `update_goal(complete)`，call id 又是确定值（`…-<goalId>-<revision>`）；九条相同 `tool_call` id 堆积后在 agy 路由上无感，但切到 HTTP provider 就会永久 `400 Duplicate 'call_id'`。
  - 现在扫描在最近一条真实用户消息处停止；新增 `resolveGoalContext(messages, live)` 让实时 goal 视图权威（`null` → 绝不合成完成；`undefined` → 旧宿主走历史回退）；每次发号都唯一（`…-<time36>-<seq36>`）；`sessionGoal()` 的日志回退也不再返回已完成/阻塞的目标。

- **修复(client)：压缩账号弹窗、对齐额度进度条。**（感谢 @Ronnoc，#81）
  - 4 个以上账号不再截断第 4 张卡片（`max-height: min(88vh, 880px)`、更紧凑的卡片内外边距）；左侧窗口标签列固定 64px，所有进度条起止 X 对齐；状态徽章 `nowrap`+`flexShrink: 0`，`冷却中` 不再逐字换行。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.3...v0.6.4

## 0.6.3 (2026-11-06)

### English

- **Fix(compaction): the compaction card now actually renders in DSH, reports real token deltas, and no longer duplicates across accounts.** (thanks @Ronnoc, #79)
  - DSH's markdown renderer uses `allowDangerousHtml: false`, so the previous raw `<div class="agy-compaction-card">` marker was escaped into visible text. The marker is now a standard blockquote **link** (`> [✂️ 上下文已压缩 · 128.5k → 14.2k tokens (-89%)](#agy-compaction-card?…)`) that the client enhancer upgrades to the native card — and legacy raw/escaped markers still upgrade.
  - Token accounting summed only `input_tokens` (the uncached delta), so cards fired at tiny counts like `4.6k → 205`; `calcPromptTokens()` now adds `cache_read_tokens` + `cache_write_tokens` for the real prompt size.
  - Multi-account compaction cleared only the active account's binding, so rotating steps re-triggered duplicate cards; compaction now invalidates every binding for the session across accounts and debounces repeated notices.
  - Hardening on merge: marker query values now percent-encode `( ) ' !` too, so a digest containing parentheses can't terminate the markdown link early.

### 中文

- **修复(compaction)：压缩卡片现在能在 DSH 里真正渲染、显示真实 token 变化，且不再跨账号重复。**（感谢 @Ronnoc，#79）
  - DSH 的 markdown 渲染器 `allowDangerousHtml: false`，旧的原始 `<div class="agy-compaction-card">` 标记会被转义成可见文本。现改为标准引用块**链接**（`> [✂️ 上下文已压缩 · 128.5k → 14.2k tokens (-89%)](#agy-compaction-card?…)`），由客户端增强器升级为原生卡片；旧的原始/转义标记仍可升级。
  - token 记账只加 `input_tokens`（未缓存增量），导致卡片在 `4.6k → 205` 这种小值就触发；`calcPromptTokens()` 现加上 `cache_read_tokens` + `cache_write_tokens` 得到真实 prompt 规模。
  - 多账号下压缩只清当前账号的绑定，切换账号的后续步骤会重复触发卡片；现按会话清空所有账号的绑定并对重复提示去抖。
  - 合并时加固：标记的查询值额外百分号编码 `( ) ' !`，避免含括号的摘要把 markdown 链接提前截断。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.2...v0.6.3

## 0.6.2 (2026-11-06)

### English

- **Fix(quota): Argon is weekly-only when the backend folds it into the Gemini bucket, and `/agy clear-cooldown` can now lift a quota bench (issue #77).** (thanks @hjwsm1989, #78)
  - The model-level fallback filed Argon's **weekly** `quotaInfo` under `remainingFraction` (the 5-hour slot), so the 10% 5h floor benched accounts whose weekly quota was still above the 5% weekly floor — the `5% < weekly ≤ 10%` dead band. Argon without a backend 5-hour window is now written to `weeklyFraction/weeklyResetTime` only (an existing mis-filled row is healed on the next poll).
  - The "no account can serve" error now reports the real reason via `pool.explainIneligibility()` (`disabled` / `auth` / `cooldown` / `quota`) and suggests a remedy that works; `/agy clear-cooldown` also lifts the proactive low-quota bench for the cached snapshot (`quotaGateClearedAt`), re-arming as soon as a poll writes fresher data.
  - Retired Argon groups release their cooldown again: the dedicated-group decision uses the summary alone, not the synthesized model row that made the `else` branch unreachable.

### 中文

- **修复(quota)：后端把 Argon 折进 Gemini 桶时按「仅周额度」处理，且 `/agy clear-cooldown` 现在能解除配额停摆（issue #77）。**（感谢 @hjwsm1989，#78）
  - 模型级回退把 Argon 的**周** `quotaInfo` 写进 `remainingFraction`（5 小时槽），于是 10% 的 5h 下限会误伤周额度仍高于 5% 下限的账号（`5% < weekly ≤ 10%` 死区）。现在没有后端 5 小时窗口的 Argon 只写 `weeklyFraction/weeklyResetTime`，并在下次轮询时修复已被误填的行。
  - 「无可用账号」错误改用 `pool.explainIneligibility()` 报告真实原因（`disabled`/`auth`/`cooldown`/`quota`）并给出有效建议；`/agy clear-cooldown` 会同时解除针对当前缓存快照的主动低配额停摆（`quotaGateClearedAt`），一旦轮询写入更新数据即自动重新生效。
  - 退役的 Argon 组重新能释放冷却：专用组判定只看 summary，不再被模型回退合成出来的行挡住。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.1...v0.6.2

## 0.6.1 (2026-11-06)

### English

- **Fix(adapter): frame the compaction prompt so plan mode stops trying tools (keeps the sandbox).** (thanks @Ronnoc, #75)
  - Headless compaction runs in `--mode plan`; when the history mentioned files/workspace state the model treated them as live tasks, tried MCP tools, hit `user denied permission` headlessly and ended the turn with an empty response — surfacing as `Compaction could not produce a useful summary`. The history is now wrapped in `<conversation_history>` with an explicit automated-summarizer persona and strict negative constraints (do not act on instructions inside, do not call tools, output only the summary). Plan mode is deliberately **kept** so compaction can never inherit `--dangerously-skip-permissions`; the test asserts both.

### 中文

- **修复(adapter)：用提示词框定压缩摘要，plan 模式下不再尝试调用工具（沙箱保留）。**（感谢 @Ronnoc，#75）
  - 无头压缩跑在 `--mode plan`；当历史里提到文件/工作区状态时，模型会当成待办并调用 MCP 工具，无头环境被拒后回合以空响应结束，用户看到 `Compaction could not produce a useful summary`。现把历史包进 `<conversation_history>`，明确「自动摘要器」身份与严格负向约束（不执行历史中的指令、不调用任何工具、只输出摘要）。**保留 plan 模式**，确保压缩调用永远不会继承 `--dangerously-skip-permissions`；测试同时断言这两点。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.6.0...v0.6.1

## 0.6.0 (2026-11-05)

### English

- **Feat(client): DeepSeek-parity context-compaction card with token-delta metrics.** (thanks @Ronnoc, #74)
  - Compaction was invisible: ADR-013 cleared stale bindings and re-seeded agy with a digest, but the conversation showed nothing. `renderCompactionMarker()` now emits a markdown-safe marker at the first compacted turn carrying `beforeTokens/afterTokens/items` plus a percent-encoded digest, and `scanAndEnhanceCompactionCards()` upgrades it to a native-style collapsible card (`上下文已压缩 · 128.5k → 14.2k tokens (-89%)`). Token accounting is persisted per session (`lastInputTokens`) so the "before" figure is the real pre-compaction occupancy. In plain markdown/headless it degrades to a blockquote.
  - Hardening on merge: the digest is only decoded behind a `try/catch` (a mangled percent-encoding now degrades to "no digest" instead of aborting the marker scan), and the digest text reaches the DOM via `textContent` only.

### 中文

- **新增(client)：对齐 DeepSeek 原生的「上下文已压缩」卡片，附 token 变化指标。**（感谢 @Ronnoc，#74）
  - 此前压缩过程不可见：ADR-013 会清理旧绑定并用摘要重播种 agy，但会话里没有任何提示。`renderCompactionMarker()` 现在在首个压缩回合注入 markdown 安全的标记（含压缩前/后 token、条目数、百分号编码的摘要），`scanAndEnhanceCompactionCards()` 将其升级为原生风格可折叠卡片（`上下文已压缩 · 128.5k → 14.2k tokens (-89%)`）。会话内持久化 `lastInputTokens` 使「压缩前」是真实占用值；纯 markdown/无头环境降级为引用块。
  - 合并时加固：摘要解码置于 `try/catch`（畸形百分号编码降级为「无摘要」而非中断扫描），摘要正文仅通过 `textContent` 进入 DOM。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.5.7...v0.6.0

## 0.5.7 (2026-11-05)

### English

- **Fix(adapter): a generic agy CLI failure no longer blacklists a model as effort-unsupported.** (thanks @skyzzq, #73)
  - `parseEffortUnsupported()` had a fallback branch that learned ANY `invalid model selection … --effort` echo. agy echoes the whole invocation on unrelated failures (`…): quota exhausted`, `rate limit exceeded`, TLS/auth jitter), so one quota blip permanently recorded the model in `effort-unsupported.json`; DSH core then threw `model … does not support reasoning effort` on every later turn. The fallback now requires the error text itself to say effort is unsupported; adds regression cases for quota/rate-limit echoes.

### 中文

- **修复(adapter)：agy 的普通 CLI 失败不再把模型误记为「不支持 effort」。**（感谢 @skyzzq，#73）
  - `parseEffortUnsupported()` 的回退分支会对任何包含 `invalid model selection … --effort` 的报错做学习。agy 在额度耗尽/限流/TLS 抖动时会回显整条调用（`…): quota exhausted`、`rate limit exceeded`），于是一次抖动就把模型永久写进 `effort-unsupported.json`，随后 DSH 核心对之后每一轮都抛 `model … does not support reasoning effort`。现回退分支要求错误文本自身明确说明 effort 不受支持；补充额度/限流回显的回归用例。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.5.6...v0.5.7

## 0.5.6 (2026-11-05)

### English

- **Fix(host): a proxy blip is classified NETWORK, not AUTH (issue #71).**
  - `runLogText` reached only the narrow `looksLikeAuthVerificationJitter` set. agy 1.4.12 logs a two-second proxy flap as `keyringAuth: token validation failed due to network error (token may still be valid)`, which only the wide `looksLikeNetworkError` matches — so `transportFailure` was false and a healthy account was quarantined as `AUTH`. The decision now lives in a pure, tested `isTransportFailure({…})` seam that feeds the same evidence (raw error, auth text, stderr, stdout head, run log) to both matchers; the exact 1.4.12 log is a regression test.

- **Perf(client): stop re-sweeping expanded think rows and avoid forced layout.** (thanks @Ronnoc, #72)
  - `scanThinkingRows()` now queries `div[data-variant="think"]:not([data-agy-expanded="true"])`, so already-handled turns are filtered by the selector engine instead of re-walked on every mutation. `tryExpandThinkRow()` checks `aria-expanded`/`data-expanded`/hidden-display before reading `body.clientHeight`, removing a forced synchronous layout from the critical path in long conversations.

### 中文

- **修复(host)：代理抖动判为 NETWORK 而非 AUTH（issue #71）。**
  - `runLogText` 只喂给了窄匹配 `looksLikeAuthVerificationJitter`。agy 1.4.12 会把两秒的代理抖动记成 `keyringAuth: token validation failed due to network error (token may still be valid)`，而只有宽匹配 `looksLikeNetworkError` 认这句 → `transportFailure` 为 false，健康账号被当作 `AUTH` 隔离。现把判断收敛到纯函数、可测试的 `isTransportFailure({…})`（原始错误、auth 文本、stderr、stdout 头部、运行日志统一输入两个匹配器），并把真实 1.4.12 日志作为回归用例。

- **性能(client)：不再重复扫描已展开的思考行，且避免强制重排。**（感谢 @Ronnoc，#72）
  - `scanThinkingRows()` 改为查询 `div[data-variant="think"]:not([data-agy-expanded="true"])`，已处理的轮次由选择器引擎过滤；`tryExpandThinkRow()` 先查 `aria-expanded`/`data-expanded`/隐藏样式，再读 `body.clientHeight`，把强制同步布局移出长会话关键路径。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.5.5...v0.5.6

## 0.5.5 (2026-11-05)

### English

- **Fix(client): locale/dictionary registration is idempotent — retry & re-sync no longer trap the plugin in FAILED.** (thanks @Ronnoc, #70)
  - DSH's `locale.addLanguage`/`locale.register` throw when an entry already exists (`locale "pt-BR" is already registered`). The apply effect registered `pt-BR`/`es` and four `agy-link` dictionaries unconditionally, so re-applying the module (inventory page retry / fiber reconciliation) threw and marked the entry `FAILED`. Registration now checks the existing catalog and tolerates only the documented `already registered` / `already has locale` errors (anything else still rethrows); disposing never removes host-owned entries. Also hardens the settings nav-icon observer against a missing `<body>`/DOMContentLoaded timing, and isolates toolview slot registration failures.

### 中文

- **修复(client)：locale/词典注册幂等——重试与重新同步不再把插件卡进 FAILED。**（感谢 @Ronnoc，#70）
  - DSH 的 `locale.addLanguage`/`locale.register` 在条目已存在时会抛错（`locale "pt-BR" is already registered`）。apply effect 无条件注册 `pt-BR`/`es` 与四份 `agy-link` 词典，插件重载/条目重试时会抛异常并把条目置为 `FAILED`。现注册前检查现有目录，仅容忍 `already registered`/`already has locale` 两类错误（其它仍抛出）；dispose 不会删除宿主已有的条目。同时加固设置导航图标的 observer（body/DOMContentLoaded 时机）并把 toolview 槽位注册失败隔离。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.5.4...v0.5.5

## 0.5.4 (2026-11-05)

### English

- **Fix(quota): serialize Windows CLI quota refresh and close two Windows slot-isolation holes.** (thanks @Ronnoc, #69)
  - `readCliUsageFamilies` ran `agy -p /usage` **without** the credential-slot mutex. On Windows the OS credential store is one shared slot that secondary runs temporarily swap, so an in-flight CLI read could attribute a secondary account's quota/reset to the primary. The read now holds `credentialSlotMutex` (4 s timeout, REST fallback on contention), and forced refreshes run sequentially on Windows.
  - `cliSlotHoldsAccount()` could tautologically match the slot against itself when no independent durable credential/disk token existed; `getStoredToken()` now takes `allowKeychainFallback` and the slot check refuses that self-match.
  - Deduplicates the Windows credential read via `wincred.readWindowsCredentialRaw`, and makes `defaultPoolDir()`/`isolatedHomeEnv()` recover the top-level `.dsh/agy-accounts` when invoked inside an isolated account dir (prevents nested credential files / mislabeled accounts).

### 中文

- **修复(quota)：Windows 下串行化 CLI 额度刷新，并堵住两个槽位隔离漏洞。**（感谢 @Ronnoc，#69）
  - `readCliUsageFamilies` 调 `agy -p /usage` 时**没有**持 `credentialSlotMutex`。Windows 的凭据存储是单槽，子账号运行会临时换槽，于是进行中的 CLI 读取可能把子账号的额度/重置时间记到主账号。现读取期间持锁（4s 超时，争用则回退 REST），Windows 的强制刷新也改为顺序执行。
  - `cliSlotHoldsAccount()` 在缺少独立持久凭据/磁盘 token 时可能拿槽位与自己比对（恒真）；`getStoredToken()` 新增 `allowKeychainFallback`，该检查拒绝这种自匹配。
  - 通过 `wincred.readWindowsCredentialRaw` 复用 Windows 凭据读取；`defaultPoolDir()`/`isolatedHomeEnv()` 在隔离账号目录内调用时恢复到顶层 `.dsh/agy-accounts`（避免嵌套凭据文件与账号误标）。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.5.3...v0.5.4

## 0.5.3 (2026-11-05)

### English

- **Fix(models): a missing Google per-model quota breakdown no longer hides Gemini 4 Argon for Google AI Ultra (issue #68).**
  - `accountHasArgon()` treated *"a `google` quota group exists but has no `models` list"* as an authoritative negative, so the discovered-catalog fallback below it was unreachable. Ultra folds Argon into the shared Gemini bucket and omits the per-model list entirely, so Ultra accounts never saw `Gemini 4 Argon` in `/model`. A negative is now only authoritative when the Google group DOES enumerate its models (a free/standard account listing them without Argon); a missing list is treated as unknown and the per-account discovered catalog decides. Adds Ultra + free-breakdown regression tests.

### 中文

- **修复(models)：Google 配额缺少逐模型明细时不再把 Gemini 4 Argon 从 Google AI Ultra 账号隐藏（issue #68）。**
  - `accountHasArgon()` 把「存在 `google` 配额组但没有 `models` 列表」当成权威否定，导致后面的已发现目录回退永远不可达。Ultra 会把 Argon 折进共享的 Gemini 桶并完全不发逐模型列表，因此 Ultra 账号在 `/model` 里始终看不到 `Gemini 4 Argon`。现在只有 Google 组**确实枚举了模型**时（免费/标准账号列出模型但不含 Argon）才判为否定；缺少列表视为未知，由该账号的已发现目录决定。补充 Ultra 与免费账号逐模型明细的回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.5.2...v0.5.3

## 0.5.2 (2026-11-04)

### English

- **Fix(client/translate): the translation card is a native DSH surface.** It read as a foreign banner inside a transcript: a blue→purple→pink gradient fill, a gradient border with a top-right bloom, a gradient wordmark and a "Translated by Gemini" footer stacked on a second header row - all in saturated brand colour. It now follows the host's own tool-card recipe: a 0.5px hairline (`--dsw-alias-border-l1`), the markdown code-block fill, a 12px radius and a code-block-banner header. Identity is reduced to one monochrome spark plus the localized 「Gemini 译文」 label (the spark takes the DSH accent token); model/effort ride the header as caption meta; copy / show-original / collapse share one flat action group that wraps as a unit, so a narrow panel truncates the meta instead of splitting the buttons.
- **Feat(client/settings): pick the translation model and effort from the Auto-translate row.** Both were config-file/env-only, so changing how the translation call runs meant editing settings and restarting. Two native dropdowns now sit on the right of that row and write through the existing `POST /config`; the empty value still means "let the host decide". Layout measured rather than guessed: at the 640px panel the toggle plus both selects stay on ONE line (label absorbs the shrink) and the description wraps; below 680px the selects stretch to share the line.
- **Fix(client): the console can no longer flash while scrolling.** The 0.4.72 flicker fix added two compositing hints while chasing that symptom - `contain: content` on the panel and `transform: translateZ(0)`. Both are themselves Chromium traps here: paint containment on an ancestor of a scrolling subtree makes the compositor drop and rebuild the backing layer mid-scroll, and a forced layer over a translucent fixed backdrop re-composites the whole panel per frame. A 640px panel needs neither; plain `overflow: hidden` already clips it, and the decorative shimmer loses its `will-change`. Two isolation holes are closed too: wheel/touch over any part of the overlay that is not its own scroller (header, padding, the dim itself) no longer leaks to the transcript behind, and the same applies while the console is open on phone-width. Reported flash: **gone** on the reporter's machine.
- A temporary Alt+Shift+F render probe used to bisect that flash was removed before this release.

### 中文

- **修复(client/translate)：译文卡片改成 DSH 原生表面。** 之前它在会话里像个"外来的横幅"：蓝→紫→粉渐变底、带左上光晕的渐变边框、渐变字标，再加一行"Translated by Gemini"页脚压在第二个标题行上，全是高饱和品牌色。现在照抄宿主自己的工具卡片配方：`--dsw-alias-border-l1` 发丝线、markdown 代码块底色、12px 圆角、代码块横幅式表头。身份只剩一枚单色星形 + 本地化的「Gemini 译文」标签（星形取 DSH accent 令牌）；模型/档位降级为表头 caption 元信息；复制 / 看原文 / 折叠合并成一组扁平操作，按整体换行——面板窄时先截断元信息，而不是把按钮拆开。
- **新增(client/settings)：在"自动翻译"那一行直接选翻译模型与档位。** 这两个原本只能改配置文件/环境变量，改一次就要重启。现在该行右侧是两个原生下拉（走既有的 `POST /config`），空值仍表示"交给宿主决定"。布局是按实测定的：640px 面板下开关 + 两个下拉保持**一行**（靠标签列收缩吸收），描述换行；680px 以下下拉按行均分。
- **修复(client)：控制台滚动时不再闪屏。** 0.4.72 的防闪补丁为了追同一个症状加了两个合成提示——面板上的 `contain: content` 与 `transform: translateZ(0)`——它们在这里本身就是 Chromium 的坑：滚动子树祖先上的 paint containment 会让合成器在滚动中途丢弃并重建 backing layer；而半透明固定背板上的强制图层会每帧重合成整个面板。640px 面板两者都不需要，`overflow: hidden` 本来就裁得干净，装饰光晕也去掉了 `will-change`。同时补上两个隔离漏洞：覆盖层内任何**非自身滚动区**（表头、内边距、遮罩本体）上的滚轮/触摸不再漏给后面的会话；手机宽度下控制台打开时同理。报告者的闪屏：**已消失**。
- 发布前移除了用于二分定位该闪屏的临时 Alt+Shift+F 渲染探针。

### Full Changelog

https://github.com/amlyczz/dsh-agy-link/compare/v0.5.1...v0.5.2

## 0.5.1 (2026-11-04)

### English

- **Feat(client): the translation card is a Gemini surface now, not a generic notice.** The card carries the official four-point spark filled with Google's brand gradient (`#4285F4 → #9B72CB → #D96570`), the gradient wordmark, a hairline brand border with a soft top-right bloom, and a "Translated by Gemini" attribution line. Copy and the original-text toggle move onto pill buttons, and the per-reply action glyph reuses the same gradient spark, so the affordance reads as Gemini before you hover. Every colour is an rgba overlay or a DSH token, so the card holds up in both themes, and each render mints its own gradient id so several cards can coexist.
- **Fix(client): the reply action settles even when the panel remounts mid-flight.** The chat timeline re-creates the transcript whenever a card lands in it, so the instance that started a translation could be gone before the promise resolved — its `setState` was a no-op and the spinner never stopped. Action state is now published to every mounted instance (`setActionState` / `subscribeActionState`) and `ACTION_INFLIGHT` alone decides `working`, so the surviving instance settles to `done`; the durable-record lookup still keeps a finished card `done` across reloads and session switches.
- **Fix(client): the hover hint can no longer leak as body text.** The tooltip node now carries the `.agy-tsl-tip` class that owns its bubble styling, and `showTip()` repairs a node left behind by an older build (class plus `position: fixed`) before showing it. A missing stylesheet now degrades to "no hint", never to a stray line under the action strip.
- **Fix(host): a bound translation explains the reply it was given, not one it remembers.** With `translateBindConversation` the host used to send the raw source text on every turn, which left the model free to answer from an earlier turn it had seen. Each turn now sends `buildTranslationRequest()` — an explicit "current turn's reply" instruction plus the source — while the persona still goes out once per conversation. The prompt also stopped being a style contract: unpack jargon before moving on, keep conclusions and conditions, and never compress a long answer into a verdict.
- **Docs: README rewritten for 0.5.x.** One file with Chinese and English, refreshed pt-BR / es / en standalone pages, a dedicated Console and settings section (header badge, account card, runtime note, pool scheduling, auto-warmup, auto translate, effort, model visibility), a complete [configuration reference](docs/CONFIGURATION.md), and re-captured screenshots (console, model picker, settings) with mailbox and alias redaction.

### 中文

- **新增(client)：翻译卡片改成 Gemini 专属外观，不再是一张通用提示条。** 卡片带官方的四点星标（用 Google 品牌渐变 `#4285F4 → #9B72CB → #D96570` 填充）、渐变字标、品牌细描边与右上柔光，底部有「Translated by Gemini」署名；复制与原文对照换成胶囊按钮，回复动作条上的图标复用同一枚渐变星标，光标移上去之前就认得出是 Gemini。所有颜色都是 rgba 叠加或 DSH 令牌，深浅主题都成立；每次渲染各自生成渐变 id，多张卡片可以共存。
- **修复(client)：面板中途重挂载时，回复动作也能收尾。** 聊天气泡里一有新卡片落地，DSH 就会重建时间线，发起翻译的那个实例可能在 Promise 完成前就没了——它的 `setState` 是空操作，转圈永远不停。现在状态通过 `setActionState` / `subscribeActionState` 广播给所有已挂载实例，`working` 只看 `ACTION_INFLIGHT`，于是活下来的那个实例能落到 `done`；跨刷新、跨会话仍由持久化记录把已完成的卡片保持在 `done`。
- **修复(client)：悬停提示不会再漏成正文。** 提示节点现在带上负责气泡样式的 `.agy-tsl-tip` 类，`showTip()` 还会先修复旧构建遗留的节点（补类名与 `position: fixed`）。样式表缺失时最坏只是「没有提示」，不会在动作条下面多出一行字。
- **修复(host)：绑定会话里的翻译只讲这一轮给的回复，不去翻历史。** 开了 `translateBindConversation` 时，以前每轮只发原文，模型可能拿它记住的上一轮来答。现在每轮都发 `buildTranslationRequest()`——明确「当前这一轮 AI 回复」再加上原文，人格仍然每条会话只发一次。提示词也不再是风格契约：先解释术语再往下讲，结论与条件必须留着，别把长回答压成一句结论。
- **文档：README 按 0.5.x 重写。** 单文件中英双语，pt-BR / es / en 三份独立页同步，新增「控制台与设置」一节（顶栏徽标、账号卡片、运行方式、号池调度、周额度预热、自动翻译、思考强度、模型显示），补上完整的[配置参考](docs/CONFIGURATION.md)，并重拍了截图（控制台、模型选择器、设置页），邮箱与别名已打码。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.5.0...v0.5.1

## 0.5.0 (2026-11-03)

### English

- **Feat(translate): `/tsl` — Gemini rewrites the session output in plain language, pinned under the reply.**
  - One unified entry (`TranslationService`) serves three consumers: the `/tsl` command, an opt-in automatic post-turn hook, and a per-reply "译成人话" action. The model call rides this plugin's own auxiliary adapter route (`purpose:'translation'`), so it uses the same account pool — **a quota-exhausted account is cooled down and the retry lands on the next account automatically** — while staying out of conversation bindings, tools and concurrency slots.
  - Defaults to `gemini-3.8-flash` · `high` (configurable, with a live-catalog fallback chain). Each result is persisted as a `plugin:agy-link/translation` session record and rendered as a labelled **"✨ Gemini translation" card anchored directly under the translated reply**; it survives reloads, keeps the original text behind a toggle, and never enters model-visible history. Historical turns get the same card from a hover action.
  - Auto mode is **off by default** (`autoTranslate`, toggled in Settings → Antigravity, or per session with `/tsl auto on`). It reacts only to new `turn/end` completions, skips turns already produced by the translate model, throttles repeated runs, and never disturbs the agent loop when translation fails.
  - Adapter: `purpose:'translation'` joins the auxiliary channel but keeps the caller's explicit reasoning effort (aux calls would otherwise pin Gemini to `low`) and is exempt from `allowAuxiliary`.

- **Client polish, same release.** The settings panel drops the permission-mode row — the permission mode stays `skip` (still overridable by config / `DSH_AGY_MODE`, e.g. headless runs). The reasoning-effort row **stays**, relabelled **Default thinking effort** (`auto` / `low` / `medium` / `high`): it seeds the level DSH's session **model menu** starts on (`defaultEffort` defaults to `high`, mapping 1:1 to agy's levels) while the menu itself can still switch it per model. Auto-warmup and auto-translate toggles use native `[ On | Off ]` segmented capsule button groups matching pool scheduling, cleanly demonstrating that auto-translation is disabled by default.

- **Fix(client): closed-loop translation action state machine & DSH event extraction.** The Gemini translation button now transitions cleanly through `idle` (Gemini spark) -> `working` (true circular SVG spinner with rotation animation and click guard) -> `done` (green checkmark, kept while the card exists) / `error` (red retry icon, reverts after 3s), stopping event propagation on click. On the host side, `sessionEvents()` reads real DSH sessions via `session.snapshotEvents()` and `session.ownEvents()`, and `appendRecord()` supports native `session.append()`, eliminating `SESSION_UNAVAILABLE` failures when requesting translations. Unindexed messages fall back gracefully to the latest completed turn.

- **Fix(client): the hint actually shows, and the button state survives a remount.** Three follow-ups from dogfooding:
  - **Hover hint**: the native `title` bubble never appeared inside the desktop shell (and DSH's internal `Tooltip` primitive is not exposed to plugin bundles), so the action owns a small CSS tooltip. Root cause of the first attempt rendering as **inline text next to the icon**: `injectStyles()` returned early whenever the style tag already existed, so after a plugin reload the *older* sheet stayed and the newly added hover rules never applied — the tooltip `<span>` was then a plain text node in the action row. The sheet is now self-healing (it rewrites the tag when the content differs), its id is versioned (`…-tsl-css-v2`), and the hint is drawn by `::after` from a `data-tip` attribute instead of a real node, so **a missing stylesheet degrades to "no hint" rather than leaked text**. It grows to the **right** because the action strip hugs the left edge of the reply, where a centred bubble would be clipped by the transcript scroller. Verified in a browser in both states: stylesheet present → dark bubble on hover; stylesheet absent → clean icon row, no stray text.
  - **State persistence**: the chat timeline re-creates the panel when the window regains focus, so component-local state used to snap back to `idle` mid-flight ("the state vanishes when I switch windows"). The state now lives in a module-level map plus an in-flight set, and on every mount the button asks the new `GET /plugins/agy-link/translate/state?session=&message=` whether this reply already owns a durable record — so **a finished translation keeps its ✓ after a window switch, a session switch or a full page reload**, and a request still running is restored as the spinner instead of looking un-translated. A successful run now stays `done` (the card is durable) instead of reverting to `idle` after 2.5s; only an error auto-clears, back to retryable `idle` after 3s.

- **Fix(issue #67): a model that refuses `--effort` no longer breaks every turn.** agy 1.4.6 (Windows) rejects the *whole* invocation when `--effort` is passed to a model that does not take one — `invalid model selection (… --effort "medium"): --effort is not supported for model "gemini-3.8-flash"` — and with the fallback catalog active (which advertises `low/medium/high` for the Gemini Flash family as a *guess*) a single `defaultEffort` setting made every request fail. Effort support is now learned from agy itself: the refusal is parsed for the model id, that model is replayed **once without `--effort`** so the turn succeeds (the refusal arrives before any output, so the replay is safe), it is persisted to `~/.dsh/agy-link/effort-unsupported.json` so a restart never asks again, and the model stops advertising `reasoning.efforts` — the session model menu drops its effort row instead of offering levels agy will reject. Visible in `/plugins/agy-link/status` (`effortUnsupported`) and the `/agy doctor` report for support. Invariant: an effort mismatch may cost one extra agy process, never a failed turn. The one-shot path (`agy_ask`) honours the same learned list — it spawns agy directly — and `runAgyOnce` now prefers the result envelope's own error over a bare `agy exited with code 1: `, which is what made that path unable to learn (and hard to diagnose) in the first place.

- **Feat(translate): one agy conversation per DSH session (1:1), so the translation persona is sent once.** Translations used to spawn a brand-new, unbound agy call every time and re-send the whole instruction block. Now a translation conversation is bound per DSH session under `<sessionKey>#tsl` (account-scoped like the turn binding, so it never collides with it and inherits the cooldown/re-seed behaviour), running with `--conversation`, `--mode plan` and the **session's own workspace as cwd**. The first message carries the persona: who agy is, **the DSH session id**, that workspace, the absolute path of the session's raw log (`~/.dsh/sessions/*/session-<id>/session.*.jsonl.zstd`) with a `zstd -dc … | jq` recipe, and a bounded digest of the thread — so agy can look the history up itself. Later translations reuse the conversation.
  - Measured on real agy while building this, and it changed the design: in a bound conversation a bare source text — and even a 6-char "把这段讲成人话" cue — produced an **empty answer** or an off-task "I am researching the codebase…", while the short request line answered correctly every time (55 chars, 22s cold; 29 chars, 32s on the bound conversation). So the **persona** goes out once and the **request line stays**: `translateBindConversation=false` restores the old always-self-contained form.

- **Fix(client): the hint is a body-level node BELOW the row — DSH's own portal shape.** Going above was the wrong cure: every other hint in the strip (copy, thumbs, branch) shows below, so alignment broke. The real difference is that DSH's tooltip is a portal: it is not a child of the scroller, so it can float over the composer instead of being clipped by it. Ours now matches that: one lazily-created singleton node appended to body, position: fixed, hidden by INLINE styles (so a stale stylesheet can still only mean "no hint", never leaked text), shown on hover/focus with the localized label and positioned BELOW the anchor (+6px, centred, clamped to the viewport; it flips above only at the viewport edge, which the composer cannot trigger). Verified in a browser with the shipped sheet: the layout that showed the bubble half-covered now renders it 6px under the row, fully inside the viewport, floating over the composer exactly like the primitive does.

- **Superseded in the same night: the hint briefly went ABOVE the row** (a data-tip-side flip, no longer in the code) to dodge the composer. It broke alignment with every other hint and is replaced by the body-level node above.

 Anchoring the bubble below the icon was right for matching DSH's own strip, but the affordance lives on the NEWEST reply — the row sits directly above the composer, and the bubble ended up half-hidden behind it. Above is now the default (and the no-script fallback); `placeTip` measures the row against its nearest scrollable ancestor on hover/focus and only flips below when there is less than one bubble of room up there, writing `data-tip-side` for the stylesheet to act on. Verified in a browser replicating the reported layout: the bubble renders above the row, fully inside the transcript, clear of the composer, with the DSH tokens unchanged.

- **Fix(client): the reply hint now uses DSH's own tooltip tokens.** The bubble was white-on-light with its own caret and sat above the icon, so it read as a foreign widget next to DSH's dark "有问题的回答" bubble. It now copies the primitive's own bubble verbatim — `--dsw-alias-tooltip-bg` / `--dsw-static-neutral-bluish-00`, 13px/20px, `3px 7px`, `--dsw-radius-sm`, no caret, `.15s` fade-in, below the anchor and centred — so the action strip has exactly one tooltip look. Verified against the shipped primitive: computed background, colour, font-size, line-height, padding, radius and the anchor gap are identical.

- **Perf(context): tool payloads no longer crowd out the history digest (80/20).** A digest budget is spent by payloads, not by decisions: in this session's real context-transfer file, **91% of the 691 KB was `Tool result` bodies** (376 records, p90 ≈ 4 KB, max 40 KB) while asks and answers together were under 9%. Tool result lines are now middle-elided to 800 B by default (`elideMiddle`: head + `…[elided NB]…` + tail, so a command's verdict at the end still survives), tunable per call with `toolLineBytes`. Projected on that same file: 691 KB → ~236 KB (−66%) with every user ask, every assistant reply and the head+tail of every tool call retained; `toolLineBytes: 400` would land at ~163 KB (−76%).

- **Prompt(translate): one line instead of a style contract.** The six-rule prompt ("结论先行 / 去黑话 / 保留可执行信息 / 输出 Markdown…") made Gemini write a book report — headings, bullet lists, formal register — which is the opposite of "人话". It is now a single sentence asking for the same explanation you would give a colleague out loud, plus the three constraints that actually matter (plain words, keep the meaning, invent nothing). A long source gets one budget hint ("挑重点讲清楚") rather than a format mandate. Live check on a real 7,905-char structured reply: conversational prose in four short paragraphs, no headings, no lists.

- **Fix(translate): an empty model answer is now retried instead of failing the turn.** A live failure was diagnosed as agy/Gemini finishing with a clean `stop` and **no visible text at all** after ~25s (no error envelope, no max-tokens cut): the call was reported as a generic `AGY_ERROR`, so the bounded retry — which only covered account/transport failures — never re-asked, and the user just saw a failed translation. The runner now reports this case as its own `EMPTY_RESPONSE` code, includes the finish kind in the message and logs model/effort/duration to the host log, and the code joined the retryable set with a longer (~0.9s) back-off than an account stall. Verified live: the same reply that failed translated fine on a re-run (961 chars, 53s), so the condition is transient rather than prompt-specific.

### 中文

- **新增(翻译)：`/tsl` —— 用 Gemini 把会话输出改写成大白话，并固定显示在该回复下方。**
  - 统一入口 `TranslationService` 同时服务三个消费者：`/tsl` 命令、可选的"回合结束自动翻译"、以及每条回复上的「译成人话」按钮。模型调用走本插件自己的辅助通道（`purpose:'translation'`），复用同一账号池——**额度耗尽的账号会被冷却，重试自动落到下一个账号**，同时不绑会话、不暴露工具、不占并发槽。
  - 默认 `gemini-3.8-flash` · `high`（可配置，并有目录回退链）。结果以 `plugin:agy-link/translation` 记录持久化，渲染为「✨ Gemini 译文」卡片并**锚定在被翻译回复的正下方**：重载后仍在、可展开对照原文、永不进入模型可见历史。历史回合通过悬浮按钮按需生成同一张卡片。
  - 自动模式**默认关闭**（`autoTranslate`，设置 → Antigravity 开关，或 `/tsl auto on` 按会话覆盖）：只响应新的 `turn/end`，跳过翻译模型自己产出的回合，限制重复频率，翻译失败绝不影响 agent 主循环。
  - 适配器：`purpose:'translation'` 纳入辅助通道，但保留调用方显式档位（否则辅助调用会把 Gemini 钉在 `low`），且不受 `allowAuxiliary` 限制。

- **同版本内的客户端打磨。** 设置面板移除「权限模式」一行——权限模式固定 `skip`（仍可用配置 / `DSH_AGY_MODE` 覆盖，例如无头运行）。思考强度一行**保留**，改名为「默认思考强度」（`auto` / `low` / `medium` / `high`）：它决定 DSH 会话**模型下拉框**的初始档位（`defaultEffort` 默认 `high`，与 agy 的等级一一对应），下拉框本身仍可按模型临时切换。自动预热与自动翻译切换均采用原生分段胶囊按钮组（`[ 开启 | 关闭 ]`），与调度策略视觉统一，明确呈现默认关闭状态（关闭态高亮），杜绝歧义。

- **修复(client/host)：Gemini 翻译动作状态机闭环与真实 DSH 事件提取。** 翻译按钮状态机完整闭环：`idle`（Gemini 星形图标）→ `working`（**真正的 SVG 旋转 Loading 圆环态**，禁用重复点击并阻止事件冒泡）→ `done`（绿色对勾，卡片存在期间保持）/ `error`（红色重试警告，3 秒后复位），各状态附带专用提示文案。服务端 `sessionEvents()` 深度适配真实 DSH 会话的 `session.snapshotEvents()` / `session.ownEvents()`，`appendRecord()` 支持原生 `session.append()` 持久化通道，根治点击翻译报 `SESSION_UNAVAILABLE` 导致无反应的问题；若特定消息 ID 未能精确定位，自动平滑回退至最新已完结回合。

- **修复(client)：提示注记真的显示出来了，按钮状态也能跨重挂载存活。** 三条来自实机使用的问题：
  - **悬浮提示**：桌面壳内原生 `title` 气泡从不弹出（DSH 内部 `Tooltip` 基元也未对插件包开放），故动作自绘 CSS 提示。首版之所以把提示**当普通文字渲染在图标旁边**，根因是 `injectStyles()` 只要发现同名 style 标签就已存在便直接返回——插件热重载后旧样式表被保留，新增的 hover 规则从未生效，于是提示 `<span>` 退化成动作条里的一个文本节点。现在样式表会自愈（内容不一致即重写）、id 带版本号（`…-tsl-css-v2`），提示改由 `data-tip` 属性配合 `::after` 绘制、不再存在真实节点，因此**即使样式表缺失也只会"没有提示"，绝不会漏出文字**。因为动作条紧贴回复左缘，提示**向右展开**，避免被会话滚动容器裁切。已在浏览器中按"有样式 / 无样式"两种状态验证：有样式 hover 出深色气泡，无样式只剩干净图标行、没有任何多余文字。
  - **状态持久化**：窗口重获焦点时聊天时间线会重建面板，组件内状态曾导致转圈中途被打回 `idle`（"切窗口状态就消失了"）。现有状态放入模块级 Map + 在途 Set，且每次挂载都会通过新增的 `GET /plugins/agy-link/translate/state?session=&message=` 询问该回复是否已有持久化记录——因此**翻译完成后，切窗口、切会话乃至整页刷新都仍保留 ✓**，仍在跑的请求也会还原成转圈态而不是看起来没翻译过。翻译成功后保持 `done`（卡片本身是持久的），不再 2.5 秒后回退 `idle`；只有失败态会在 3 秒后回到可重试的 `idle`。

- **修复(issue #67)：模型拒绝 `--effort` 时不再让每一轮都失败。** agy 1.4.6（Windows）在给不支持的模型传 `--effort` 时会**拒绝整次调用**——`invalid model selection (… --effort "medium"): --effort is not supported for model "gemini-3.8-flash"`；而 fallback 目录（把 Gemini Flash 系列的 `low/medium/high` 标成**推测**）一旦生效，用户只要设了 `defaultEffort`，每轮请求都失败。现在档位支持改为**向 agy 学习**：从拒绝文本里解析出模型 id，把这次调用**原样重放一次、只是不带 `--effort`**（拒绝发生在任何输出之前，重放安全），并把该模型写进 `~/.dsh/agy-link/effort-unsupported.json`（重启后不再问）；同时**收回能力声明**——该模型不再发布 `reasoning.efforts`，会话模型菜单里的档位行会消失，而不是让用户选到一个必然被拒的档位。可在 `/plugins/agy-link/status` 的 `effortUnsupported` 与 `/agy doctor` 报告里看到（便于支持定位）。不变式：档位不兼容最多多花一个 agy 进程，**绝不让用户的一轮对话失败**。 一次性路径（`agy_ask`，直接 spawn agy）同样遵守这份学习结果；`runAgyOnce` 的失败信息改为优先取 result 信封里的 error，而不再是空洞的 `agy exited with code 1: `——这既是它原先学不到的根因，也顺带让 `agy_ask` 失败可诊断。

- **新增(translate)：每个 DSH 会话一条 agy 翻译会话（1:1），人格只发一次。** 以前每次翻译都是一次全新的、不绑定会话的 agy 调用，并重发整个指令块。现在翻译会话按 DSH 会话绑定为 `<sessionKey>#tsl`（与轮次会话同级的账号隔离，因此互不干扰，并继承冷却/重新播种机制），以 `--conversation`、`--mode plan` 运行，**工作目录 = 该会话的项目目录**。第一条消息带人格：身份（人话翻译器）、**DSH 会话 id**、该会话工作目录、**原始日志绝对路径**（`~/.dsh/sessions/*/session-<id>/session.*.jsonl.zstd`）与 `zstd -dc … | jq` 读法，以及一段有界摘要——agy 想知道更多可以自己去读。之后的翻译复用这条会话。
  - 实机验证过程中发现了一个改变设计的事实：在已绑定的会话里**只发原文**、甚至只发 6 个字的"把这段讲成人话"，agy 会给出**空回答**，或跑偏成"我正在研究代码库…"；而带上那一行短请求行，每次都立刻正确输出（冷启动 55 字/22 秒；复用会话 29 字/32 秒）。因此**人格不重发、请求行保留**；设 `translateBindConversation=false` 可回到旧的"每次自带完整指令"形态。

- **修复(client)：提示气泡改为挂到 body、显示在动作行下方——和 DSH 自己的 portal 同构。** 改成朝上是治错了病：这一栏里其它提示（复制、点赞、分支）都在下方，朝上就破坏了统一；真正的差别在于 DSH 的 tooltip 是 **portal**——它不是滚动容器的子节点，所以能浮在输入区之上，而不是被输入区盖住。现在照此实现：`<body>` 上一个懒创建的单例节点、`position: fixed`，默认由内联样式隐藏（因此样式表过期最多只会“没有提示”，绝不会漏出文字），hover/focus 时写入本地化文案并显示在锚点下方（+6px、水平居中、视口内收边；只有视口底边才会翻到上方，输入区不会触发）。已用浏览器 + 打包后的样式表复现原版式：原先被盖住一半的情形，现在气泡落在行下 6px、完整在视口内、像基元那样浮在输入区之上。

- **同一晚被取代的中间方案：气泡曾短暂改为朝上**（`data-tip-side` 翻转，代码中已不存在）以躲开输入区。它破坏了与其它提示的一致性，现由上面的 body 级节点方案取代。

 朝下虽然和 DSH 原生动作条一致，但入口就在**最新那条回复**上——动作行紧贴输入框，气泡于是被输入区遮了一半。现在默认朝上（也是脚本没跑到时的兜底）；`placeTip` 在 hover/focus 时把动作行与最近的可滚动祖先比较，只有上方不足一个气泡高（32px）才翻到下方，并把结论写进 `data-tip-side` 交给样式表。已用浏览器复现报告中的版式验证：气泡出现在行上方、完整落在会话区域内、不与输入区重叠，DSH 令牌不变。

- **修复(client)：回复提示气泡改用 DSH 自己的 tooltip 令牌。** 之前是白底浅色 + 自绘小尖角、还挂在图标上方，摆在 DSH 原生的深色「有问题的回答」气泡旁边一眼就是外来控件。现在**逐项对齐基元自身的样式**：`--dsw-alias-tooltip-bg` / `--dsw-static-neutral-bluish-00`、13px/20px、`3px 7px`、`--dsw-radius-sm`、无尖角、`.15s` 淡入，位于锚点正下方并居中——整条动作栏只剩一种提示外观。已对照打包后的基元实测：背景色、文字色、字号、行高、内边距、圆角与锚点间距完全一致。

- **性能(context)：工具输出不再挤占历史摘要（8:2 原则）。** 摘要预算实际是被"载荷"吃掉的，不是被"决策"吃掉的：本会话真实的 context-transfer 文件里，**691 KB 中有 91% 是 `Tool result` 正文**（376 条，p90≈4 KB，最大 40 KB），而提问+回答加起来不到 9%。现在工具结果行默认做"掐头去尾留两端"的中段省略（`elideMiddle`：头 + `…[elided NB]…` + 尾，命令末尾的结论依然保留），默认 800 B，可用 `toolLineBytes` 按调用调整。按同一份文件测算：691 KB → 约 236 KB（**−66%**），且每条用户提问、每条助手回答、每次工具调用的头尾都保留；若设 `toolLineBytes: 400` 则可到约 163 KB（−76%）。

- **提示词(translate)：从"风格契约"改成一句话。** 原先六条规则（结论先行 / 去黑话 / 保留可执行信息 / 输出 Markdown…）会让 Gemini 写成一份"工作报告"——标题、分点、书面腔，恰恰不是人话。现在就是一句话：像跟同事随口解释那样讲一遍，外加三条真正必要的约束（说大白话、别改原意、别编）。原文较长时只加一句"挑重点讲清楚"，不再规定格式。实机验证：对一条 7,905 字的真实结构化回复，输出是四段短句口语讲解，无标题无列表。

- **修复(translate)：模型返回空内容时不再直接判失败，而是自动重试。** 实机失败已定位：agy/Gemini 在约 25 秒后以**干净的 `stop` 收尾但一个字的正文都没输出**（既无错误信封，也不是 max-tokens 截断）。旧逻辑把它报成笼统的 `AGY_ERROR`，而重试白名单只覆盖账号/传输类失败，于是**根本不会重问**，用户只看到一次失败的翻译。现在该情形有自己的 `EMPTY_RESPONSE` 码：错误信息带上 finish 类型、host 日志记录 model/effort/耗时，并纳入可重试集，且退避时间（约 0.9 秒）比账号类排队更长。已用实机复现验证：同一条此前失败的回复重跑成功（961 字，53 秒），说明这是**偶发**而非提示词问题。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.100...v0.5.0

## 0.4.100 (2026-11-02)

### English

- **Fix(host): stop dropping reasoning text on tool turns; debounce the negative thought cache.** (thanks @Ronnoc, #65)
  - With `--input-format stream-json`, thought text is written asynchronously to agy's SQLite DB, so on turns that immediately call a tool the initial `text` step often found `null`, and `cache.checkedSteps` then cached that miss for 5 minutes — the model's thoughts never surfaced. The cache miss skip is now a 500 ms debounce, pending thought steps are retried when tool steps arrive, and `flushBannerOnlyThoughts()` appends late-arriving prose to the reasoning block before a tool cut / result envelope closes it. Also resolves conversation DB dirs from the real HOME for isolated pool accounts.

### 中文

- **修复(host)：工具轮不再丢弃思考正文；负缓存改为短去抖。**（感谢 @Ronnoc，#65）
  - `--input-format stream-json` 下思考正文异步写入 agy 的 SQLite，若回合立即调用工具，初始 `text` 步骤常读不到（null），而 `cache.checkedSteps` 会把这次未命中缓存 5 分钟，导致思考内容永远不显示。现未命中跳过改为 500ms 去抖、工具步骤到来时重试待定思考步骤，并在工具切分/结果信封关闭前用 `flushBannerOnlyThoughts()` 补写迟到的正文；同时支持从真实 HOME 解析池账号的会话 DB 目录。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.99...v0.4.100

## 0.4.99 (2026-10-31)

### English

- **Feat(toolview): unwrap Antigravity MCP meta-tools into native terminal/search cards.** (thanks @Ronnoc, #64)
  - External MCP tools are dispatched by agy through meta-tools (`call_mcp_tool` / `callMcpTool` / `mcp__<server>__<tool>`), so every MCP call previously rendered as one repetitive `call_mcp_tool` card with raw JSON. Host mirror presenters and Client toolviews now unwrap the inner invocation: terminal-ish tools (`ops_bash`, `sh`, `shell`, …) become native Terminal cards (`$ cmd`, cwd, exit code, timeout), glob/grep become Search cards, and other MCP tools show as `<server>: <tool>`. MCP text envelopes (`{content:[{type:'text',text}]}`) are cleaned. Adds tests (588+ passing).

### 中文

- **新增(toolview)：把 Antigravity 的 MCP 元工具拆包为原生终端/搜索卡片。**（感谢 @Ronnoc，#64）
  - 外部 MCP 工具由 agy 经元工具（`call_mcp_tool` 等）调度，此前所有 MCP 调用都退化成一个重复的 `call_mcp_tool` 原始 JSON 卡片。现 Host 镜像 Presenter 与 Client Toolview 都会拆包内层调用：终端类（`ops_bash`/`sh`/`shell`…）渲染为原生终端卡片（`$ cmd`、cwd、退出码、超时），glob/grep 渲染为搜索卡片，其它 MCP 显示 `<server>: <tool>`；并清理 MCP 文本信封。补充测试（588+ 通过）。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.98...v0.4.99

## 0.4.98 (2026-10-30)

### English

- **Fix(client/mermaid): re-render a diagram after streaming settles instead of leaving the finished reply as a code block.**
  - A streaming reply rewrites its code block in place (React keeps the element and only replaces the text), so the scanner's `data-agy-mermaid` state survived every chunk. The first pass usually saw an incomplete mermaid prefix, failed to parse, and silently marked the block `fallback`; when the full text arrived the element was never rebuilt, so the block was skipped forever and stayed a plain `代码块` until the user switched sessions (which remounts the block and wipes the state — exactly the "切走再切回就显示了" symptom). The scanner now fingerprints the current source (`sourceSignature`) and remembers what it last attempted (`data-agy-mermaid-sig`); when the text changes it waits one quiet pass (`data-agy-mermaid-pending`, so intermediate stream prefixes are not rendered) and then renders the settled source. `renderInto()` also reschedules a scan on completion so a source change during an in-flight render is caught. Adds `mermaidScanAction`/`sourceSignature` regression tests (verified live: partial → full in place now ends `done` with an SVG).

### 中文

- **修复(client/mermaid)：流式回复结束后会自动重渲染图表，不再把已经完整的回复留成代码块。**
  - 流式输出会**原地改写**代码块（React 复用同一个元素、只替换文本），所以扫描器打的 `data-agy-mermaid` 状态会一直保留。第一遍扫描往往看到的是**不完整的 mermaid 前缀**，解析失败后被静默标成 `fallback`；等完整文本到达时元素并没有重建，于是永远跳过、一直显示成普通「代码块」——直到你切到别的会话再切回来（元素被重新挂载、状态被清空）才渲染，这正是“切走再切回就显示了”的现象。现在扫描器会给当前源码打指纹（`sourceSignature`）并记住上次尝试过的源码（`data-agy-mermaid-sig`）：源码变化时先等一个“安静”的扫描周期（`data-agy-mermaid-pending`，避免把流式中间态每个前缀都渲染一遍），确认稳定后再渲染完整内容。`renderInto()` 完成时也会补一次扫描，覆盖“渲染过程中源码又变了”的情况。新增 `mermaidScanAction`/`sourceSignature` 回归测试（已实测：partial → full 原地更新后最终 `done` 并出图）。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.97...v0.4.98

## 0.4.97 (2026-10-30)

### English

- **Fix(pool): switching the active account ("设为当前使用" / set primary) now refreshes that account's model catalog and always re-announces the model picker, so the composer's cached list updates immediately (e.g. Gemini 4 Argon appears after switching to a Pro/Ultra account).**
  - `/pool/set-active` refreshed via `catalog.forceRefresh(id)` and relied on `ModelCatalog` emitting an update *only when the catalog contents changed*. But the composer model picker caches its snapshot and re-reads only on the `llm/adapters-updated` event, and the visible set also depends on the active account's plan (`listModels()` filters the Argon family). So switching to an account whose catalog happened to match the previous one left the picker showing the old models (Argon missing). Added `ModelCatalog.forceRefreshAndNotify()` — refresh the target account, then emit unconditionally — and wired it into `/pool/set-active`, `/pool/primary` and `/pool/reorder`; `enable`/`remove` now announce too. Adds a regression test (identical catalog still re-announces).

### 中文

- **修复(pool)：切换「设为当前使用」/主用账号后会刷新该账号的模型目录并强制重新广播，会话窗口的模型列表立即更新（切到 Pro/Ultra 账号后 Gemini 4 Argon 正常出现）。**
  - `/pool/set-active` 之前只调 `catalog.forceRefresh(id)`，且 `ModelCatalog` 仅在**目录内容发生变化**时才发更新事件；但会话模型选择器缓存快照、只在 `llm/adapters-updated` 事件后重读，而可见集还取决于当前账号的套餐（`listModels()` 会按账号过滤 Argon）。因此切到「目录恰好与之前相同」的账号时，选择器仍显示旧模型（Argon 不出现）。新增 `ModelCatalog.forceRefreshAndNotify()`（刷新目标账号后**无条件**广播），并接入 `/pool/set-active`、`/pool/primary`、`/pool/reorder`；`enable`/`remove` 也会广播。补充回归测试（目录未变也重新广播）。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.96...v0.4.97

## 0.4.96 (2026-10-30)

### English

- **Fix(client/mermaid): serialize diagram rendering so multiple charts don't clobber each other and silently degrade to code blocks.**
  - `mermaid.render()` is not reentrant: it injects shared temporary nodes into `document.body`, and `renderInto()`'s post-render `cleanupTempElements()` sweeps all of them. When one scan pass found two or more diagrams at once (a long answer with several charts, or the first lazy load resolving for every already-pending block), concurrent renders removed each other's in-flight temp DOM — the losers threw and auto-sniffed blocks silently set `data-agy-mermaid="fallback"`, i.e. the diagram simply stayed a plain `代码块`. All renders now go through a single `enqueueMermaidRender()` promise chain so exactly one diagram is drawn at a time; a failing task never breaks the chain. Adds serialization regression tests (verified live: 4 concurrent generic fences now all render).
- **Fix(adapter): session-title calls keep their format constraints (forward the system prompt) and don't force plan mode.**
  - When DSH generates a session title (`options.purpose === 'session-title'`), the length/single-line/no-prefix constraints live in `options.system`, which was dropped (forwardSystemPrompt off, only review whitelisted), and aux calls were forced into `--mode plan` — chatty models then emitted conversational preambles that DSH stored verbatim as the title. Title calls now forward `options.system` and use `cfg.permissionMode` (no forced plan). Corrected from #63 (which used an invalid `'default'` mode); adds a regression test.

### 中文

- **修复(client/mermaid)：串行化图表渲染，避免一次扫描内的多个图表相互踩踏、静默降级成代码块。**
  - `mermaid.render()` 不是可重入的：它会向 `document.body` 注入共享的临时节点，而 `renderInto()` 渲染后的 `cleanupTempElements()` 会清扫全部这类节点。当一次扫描同时命中两个及以上图表（长回答里有多个图表，或首次懒加载对所有待渲染块同时 resolve）时，并发渲染会互相删掉对方正在用的临时 DOM——败者抛错，自动嗅探的块静默进入 `data-agy-mermaid="fallback"`，也就是图表没渲染、仍显示成普通「代码块」。现在所有渲染都经过单一 `enqueueMermaidRender()` promise 链串行执行，单个任务失败也不会中断整条链。新增串行化回归测试（已在真实客户端实测：4 个并发通用代码围栏全部渲染成功）。
- **修复(adapter)：会话标题调用保留格式约束（转发系统提示词）且不强制 plan 模式。**
  - 生成会话标题时，单行/无前缀等格式约束位于 `options.system`，此前被丢弃且 aux 调用被强加 `--mode plan`，导致模型输出客套前缀被原样当作标题。现标题调用转发 `options.system` 并使用 `cfg.permissionMode`（不再强制 plan）。实现修正自 #63（其使用了无效的 `'default'` 模式）；补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.95...v0.4.96

## 0.4.95 (2026-10-30)

### English

- **Fix(runner): stop Linux pool accounts from reading the desktop Secret Service (primary token) — isolate D-Bus per account.** (thanks @superwiboy, #62)
  - On Linux with a desktop session, agy's credential reader queries the OS Secret Service (gnome-keyring/secret-tool) before the isolated token file, so pooled sub-accounts silently used the primary account's token (primary quota drained, sub-accounts at 0 usage). `isolatedHomeEnv()` now sets `DBUS_SESSION_BUS_ADDRESS` to a nonexistent, **per-account private** path (`<home>/.no-dbus-session`), forcing agy to read only its slot token.
  - Hardening over the original patch: the dummy bus path is private to each isolated home instead of a shared world-writable `/tmp` path (which a local user could hijack by binding a fake bus socket). Adds `linuxDbusDisabledEnv()` + tests.

### 中文

- **修复(runner)：Linux 池账号不再穿透到桌面 Secret Service（读到主账号 token）——按账号隔离 D-Bus。**（感谢 @superwiboy，#62）
  - Linux 桌面会话下，agy 读取凭据时会先查系统 Secret Service（gnome-keyring/secret-tool），导致池内子账号静默使用主账号 token（主账号额度被耗、子账号 0 用量）。`isolatedHomeEnv()` 现在把 `DBUS_SESSION_BUS_ADDRESS` 指向一个不存在、且**每账号私有**的路径（`<home>/.no-dbus-session`），强制 agy 只读自己 slot 的 token。
  - 相较原补丁的加固：临时 bus 路径使用各账号私有 home，而非共享可写的 `/tmp` 路径（后者可能被本机其他用户伪造 bus socket 劫持）。新增 `linuxDbusDisabledEnv()` 及测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.94...v0.4.95

## 0.4.94 (2026-10-29)

### English

- **Security(media): block symlink escape in the static-asset route.**
  - `handleAssetRequest()` built the path with `join(assetDir, subPath.replace('\.\.',''))` and only checked `existsSync`. A symlink placed inside the asset dir that pointed outside it would be followed and served (any file type, e.g. a `.txt` with secrets). The route now canonicalizes with `realpathSync` and requires the target to stay inside the canonical asset dir (`403` otherwise). Adds a symlink-escape regression test.

### 中文

- **安全(media)：静态资源路由阻止符号链接逃逸。**
  - `handleAssetRequest()` 之前用 `join(assetDir, 去掉'..'的 subPath)` + `existsSync` 判断；若资产目录内放入一个指向外部的符号链接，会被跟随并对外提供（任意类型文件，如含密钥的 `.txt`）。现用 `realpathSync` 规范化并要求目标仍在资产目录内（否则 `403`）。补充符号链接逃逸回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.93...v0.4.94

## 0.4.93 (2026-10-29)

### English

- **Fix(oneshot): don't split a UTF-8 character when truncating an inlined file.**
  - `inlineFiles()` truncated a large text file with a raw byte slice (`buf.subarray(0, INLINE_MAX_BYTES)`), so if the 256 KiB boundary fell inside a multibyte character the prompt got a replacement char (`�`). Truncation now walks back to a UTF-8 code-point boundary (`truncateUtf8`). Adds a regression test that places a 3-byte char across the boundary.

### 中文

- **修复(oneshot)：截断内联大文件时不再把一个 UTF-8 字符切断。**
  - `inlineFiles()` 之前用裸字节切片（`buf.subarray(0, INLINE_MAX_BYTES)`），若 256 KiB 边界落在多字节字符中间，prompt 里会出现替换符 `�`。现截断回退到 UTF-8 码点边界（`truncateUtf8`）。补充把一个 3 字节字符跨边界放置的回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.92...v0.4.93

## 0.4.92 (2026-10-29)

### English

- **Fix(models): don't parse lowercase `error:`/`failed:` diagnostic lines into bogus model slugs.**
  - The two-column text fallback skipped rows starting with capital `Fetching`/`Error` only, so a lowercase `error:  …` / `failed:  …` line (two-space aligned) was parsed as a model with slug `error:`. The banner filter is now case-insensitive and also covers `failed`. Adds a regression test.

### 中文

- **修复(models)：不再把小写的 `error:`/`failed:` 诊断行解析成假模型条目。**
  - 两列文本回退只跳过首字母大写的 `Fetching`/`Error`，因此小写且以两空格对齐的 `error:  …`/`failed:  …` 会被解析成 slug 为 `error:` 的假模型。现 banner 过滤改为大小写不敏感并覆盖 `failed`。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.91...v0.4.92

## 0.4.91 (2026-10-29)

### English

- **Security(doctor): redact secret URL query parameters (`access_token`, `token`, `api_key`, …).**
  - `redactLine()` fully redacted accounts.google.com URLs but left secret-bearing query parameters on any other URL (OAuth callbacks, signed URLs) in the clear. Query keys `access_token/refresh_token/id_token/token/api_key/apikey/client_secret/key` are now masked as `<key>=<redacted>` while other query parameters are preserved. Adds a regression test.

### 中文

- **安全(doctor)：脱敏 URL 查询串中的密钥参数（`access_token`、`token`、`api_key` 等）。**
  - `redactLine()` 只整体脱敏 accounts.google.com 的 URL，其它 URL（OAuth 回调、签名链接）上的密钥查询参数会明文残留。现对 `access_token/refresh_token/id_token/token/api_key/apikey/client_secret/key` 统一掩码为 `<key>=<redacted>`，其它查询参数保留。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.90...v0.4.91

## 0.4.90 (2026-10-29)

### English

- **Fix(config): parse boolean env/plugin values case-insensitively (`TRUE`, `Yes`, `on`, …).**
  - `asBool()` only accepted the exact strings `true`/`1`, so `DSH_AGY_MCP_BRIDGE=TRUE` (or `Yes`/`on`) was silently ignored and fell back to the default — a common footgun for boolean env vars. It now trims + lowercases and accepts `true/1/yes/on` and `false/0/no/off`; anything else still falls back. Adds a regression test.

### 中文

- **修复(config)：布尔型 env/配置值大小写不敏感（`TRUE`、`Yes`、`on` 等）。**
  - `asBool()` 之前只认精确的 `true`/`1`，于是 `DSH_AGY_MCP_BRIDGE=TRUE`（或 `Yes`/`on`）被静默忽略、回落到默认值——布尔环境变量的常见坑。现 trim+小写后接受 `true/1/yes/on` 与 `false/0/no/off`，其它仍回落。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.89...v0.4.90

## 0.4.89 (2026-10-29)

### English

- **Fix(sessions): use a unique temp file for the atomic store write (multi-process safety).**
  - `SessionStore.persist()` wrote through a deterministic `".sessions.json.tmp"`. Web + headless host processes share one store, so two concurrent persists could interleave into the same temp file and race the rename — corrupting the store or failing a writer with `ENOENT`. Extracted `src/common/atomic-write.ts` (`writeFileAtomicSync`) which uses a per-write unique temp name (`<file>.<pid>.<seq>.<rand>.tmp`) and cleans it up on failure; sessions now uses it. Adds unit tests for uniqueness, no-residue, and failure cleanup.

### 中文

- **修复(sessions)：原子写改用每次唯一的临时文件（多进程安全）。**
  - `SessionStore.persist()` 之前用固定的 `".sessions.json.tmp"`。Web 与 headless 宿主进程共享同一个 store，并发写会写进同一个临时文件并竞争 rename——导致文件损坏或某个写入者 `ENOENT`。抽出 `src/common/atomic-write.ts`（`writeFileAtomicSync`），临时名每次唯一（`<file>.<pid>.<seq>.<rand>.tmp`），失败时清理；sessions 改用它。补充单测：唯一性、无残留、失败清理。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.88...v0.4.89

## 0.4.88 (2026-10-29)

### English

- **Security(media): add `X-Content-Type-Options: nosniff` and a CSP sandbox to served media/assets.**
  - The media and asset routes serve local image/SVG files from the DSH origin. They now send `X-Content-Type-Options: nosniff` (no MIME sniffing) and `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`, so an operator-supplied SVG cannot execute scripts if opened/navigated directly. Adds header assertions to the media test.

### 中文

- **安全(media)：媒体/静态资源响应增加 `X-Content-Type-Options: nosniff` 与 CSP sandbox。**
  - 媒体与静态资源路由从 DSH 同源提供本地图片/SVG。现附加 `X-Content-Type-Options: nosniff`（禁止 MIME 嗅探）与 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`，使运维提供的 SVG 即使被直接打开/导航也无法执行脚本。为媒体测试补充响应头断言。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.87...v0.4.88

## 0.4.87 (2026-10-29)

### English

- **Security(doctor): tighten existing diagnostics dir/file to 0700/0600 on every write.**
  - v0.4.86 set `mode` only at creation, so a pre-existing `diagnostics/` directory (0755 from an older version) stayed world-readable, and an overwritten report kept its old mode. `writeDoctorReport()` now `chmod`s the dir to `0700` and the file to `0600` after writing (best-effort). Adds a regression test.

### 中文

- **安全(doctor)：每次写入都把已存在的诊断目录/文件收紧到 0700/0600。**
  - 0.4.86 只在创建时设 `mode`，因此已存在的 `diagnostics/`（旧版本创建的 0755）仍可被他人读取，覆盖写同名报告也保留旧权限。现 `writeDoctorReport()` 写完后显式 `chmod` 目录为 `0700`、文件为 `0600`（best-effort）。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.86...v0.4.87

## 0.4.86 (2026-10-29)

### English

- **Security(doctor): write the diagnostic report owner-only (dir 0700, file 0600).**
  - `/agy doctor` wrote its (redacted) report with the default umask (typically 0644), so another local user could read config paths and any residual log text. The diagnostics dir is now `0700` and the report `0600`.
- **Docs(spec): add the spec index and the security-hardening invariants.**
  - `.spec/README.md` indexes the project's truth sources; `.spec/security-hardening.md` records the MCP bridge / HTTP / doctor / media / parser security invariants and the exact test that guards each one, so future changes cannot silently relax them.

### 中文

- **安全(doctor)：诊断报告改为仅本人可读（目录 0700、文件 0600）。**
  - `/agy doctor` 之前按默认 umask 写（通常 0644），同机其他用户可读到配置路径与残留日志。现目录 `0700`、报告 `0600`。
- **文档(spec)：新增 spec 索引与安全不变式文档。**
  - `.spec/README.md` 作为真相源索引；`.spec/security-hardening.md` 记录 MCP 桥接 / HTTP / doctor / media / parser 的安全不变式与对应测试，防止后续改动静默放宽。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.85...v0.4.86

## 0.4.85 (2026-10-29)

### English

- **Security(doctor): redact `Authorization: Basic`, `Cookie` and `X-Api-Key` headers.**
  - `redactLine()` only masked `Bearer …` tokens, so a doctor log line carrying `Authorization: Basic <base64>`, `Cookie:` / `Set-Cookie:`, or `X-Api-Key:` values landed in the report verbatim. All auth-carrying headers are now masked (`<name>: <redacted>`) while ordinary text is preserved. Adds a regression test.

### 中文

- **安全(doctor)：脱敏 `Authorization: Basic`、`Cookie`、`X-Api-Key` 等头。**
  - `redactLine()` 此前只处理 `Bearer …`，因此 doctor 日志中 `Authorization: Basic <base64>`、`Cookie:`/`Set-Cookie:`、`X-Api-Key:` 的值会原样落入报告。现将这些携带凭据的头统一脱敏为 `<name>: <redacted>`，普通文本不变。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.84...v0.4.85

## 0.4.84 (2026-10-29)

### English

- **Perf(parser): parse a multi-line chunk in O(n) instead of O(n²).**
  - `StreamJsonParser.feed()` walked the buffer with a `while` loop that re-sliced `this.buffer` on every newline — each slice copies the whole remainder, so a large chunk carrying many lines was quadratic in copied bytes. It now splits once (`split('\n')`, keep the torn tail), which is linear; behaviour (incl. `\r\n` stripping and torn-chunk buffering) is unchanged. Adds a large-single-chunk regression test.

### 中文

- **性能(parser)：多行 chunk 由 O(n²) 改为 O(n) 解析。**
  - `StreamJsonParser.feed()` 原来用 `while` 循环逐行 `this.buffer = this.buffer.slice(...)`，每次 slice 都会复制整个剩余缓冲，含大量行的大 chunk 呈平方级复制。现改为一次性 `split('\n')` 并保留未完成的尾部（线性）；`\r\n` 去除与断块缓冲等行为不变。补充「单个大 chunk」回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.83...v0.4.84

## 0.4.83 (2026-10-29)

### English

- **Fix(media): a malformed `file://` percent-escape no longer throws out of the media route.**
  - `resolveLocalMediaPath()` called `decodeURIComponent()` unguarded on the `file://` path. A double-encoded query (`?path=file%3A%2F%2F%2F%25E0...`) decodes to the literal `file:///%E0%A4%A`, whose inner decode throws `URIError: URI malformed` straight out of `handleMediaRequest()` (unhandled). Malformed escapes are now decoded via a safe helper that returns `null`, so the route answers `404` instead of throwing. Adds a regression test.

### 中文

- **修复(media)：畸形的 `file://` 百分号转义不再把异常抛出媒体路由。**
  - `resolveLocalMediaPath()` 对 `file://` 路径直接 `decodeURIComponent()`，未做保护。经双重编码的查询（`?path=file%3A%2F%2F%2F%25E0...`）解析出字面量 `file:///%E0%A4%A`，其内部解码抛出 `URIError: URI malformed` 并从 `handleMediaRequest()` 直接逃逸。现在改用安全解码助手，畸形转义返回 `null`，路由回 `404` 而非抛异常。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.82...v0.4.83

## 0.4.82 (2026-10-29)

### English

- **Fix(sessions): don't mis-purge live bindings whose session key contains `:`.**
  - `cleanupStaleAccounts()` split the binding key on the FIRST `:`. A DSH session id can itself be composite and contain `:` (as several plugins produce), so `ns:sess:acc_valid` parsed its "account id" as `sess:acc_valid`, which is never in the valid set — the cleanup then **deleted a live binding**. It now splits on the LAST `:` and only treats the suffix as an account id when it matches the pool shape `acc_<...>`, so colon-containing session keys are never mistaken for accounts. Adds a regression test.

### 中文

- **修复(sessions)：不再误删会话键本身含 `:` 的有效绑定。**
  - `cleanupStaleAccounts()` 之前按**第一个** `:` 切分绑定键。DSH 的会话 id 有可能本身是含 `:` 的复合键（部分插件如此），于是 `ns:sess:acc_valid` 被解析出的「账号 id」为 `sess:acc_valid`，永远不在有效集合里——清理逻辑因此**删掉了一个有效绑定**。现在改为按**最后一个** `:` 切分，且仅当后缀符合账号池形态 `acc_<...>` 时才当作账号 id，含 `:` 的会话键不会被误判为账号。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.81...v0.4.82

## 0.4.81 (2026-10-29)

### English

- **Fix(parser): bound a runaway un-newline-terminated stdout buffer.**
  - `StreamJsonParser.feed()` only split on `\n`, so a malformed/runaway stream that produced megabytes with no newline (or one giant partial line) grew the internal buffer without bound. A partial line over `MAX_STREAM_LINE_BYTES` (8 MiB) is now dropped and surfaced as a `garbage` event, keeping memory bounded; well-formed newline-delimited events are unaffected. Adds a regression test.

### 中文

- **修复(parser)：限制无换行结尾的超大 stdout 缓冲。**
  - `StreamJsonParser.feed()` 只按 `\n` 切分，若输出异常/失控产生数 MB 且不含换行（或一整条超长未完成的行），内部缓冲会无界增长。现在超过 `MAX_STREAM_LINE_BYTES`（8 MiB）的未完成行会被丢弃并以 `garbage` 事件上报，内存保持有界；正常的按行 NDJSON 事件不受影响。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.80...v0.4.81

## 0.4.80 (2026-10-29)

### English

- **Security(doctor): redact OIDC/JWT id_tokens and more provider secret shapes in `/agy doctor`.**
  - `redactLine()` already stripped `ya29.*`, `1//0…` refresh tokens, `AIza…` keys, `Bearer` headers, `4/` codes and proxy credentials, but a Google `id_token` (a JWT `header.payload.signature`), `sk-…` provider keys, and `GOCSPX-…` OAuth client secrets passed through verbatim when agy echoed them into the log ring buffer. All three are now redacted; ordinary text is preserved. Adds regression tests.

### 中文

- **安全(doctor)：`/agy doctor` 额外脱敏 OIDC/JWT id_token 及更多密钥形态。**
  - `redactLine()` 原本已脱敏 `ya29.*`、`1//0…` refresh token、`AIza…` key、`Bearer` 头、`4/` 授权码与代理凭证，但 Google `id_token`（JWT `header.payload.signature`）、`sk-…` 提供方密钥、`GOCSPX-…` OAuth client secret 在 agy 回显进日志环时仍会原样落入报告。现三类均已脱敏，普通文本保持不变。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.79...v0.4.80

## 0.4.79 (2026-10-29)

### English

- **Fix(mcp): never silently drop tools whose names collide after MCP normalization.**
  - `toMcpName()` maps any non-`[A-Za-z0-9_-]` character to `_`, so distinct DSH tools like `a.b` and `a_b` normalized to the same MCP name and the second was silently removed from `/tools` — hiding a real, possibly allowlisted, tool from the agent. Colliding names are now disambiguated with a stable `__<n>` suffix; `bridge.mjs` still calls back by the exact `_dshName`, so execution is unaffected. Adds a regression test.

### 中文

- **修复(mcp)：名称经 MCP 归一化后撞名的工具不再被静默丢弃。**
  - `toMcpName()` 会把非 `[A-Za-z0-9_-]` 字符替换成 `_`，于是 `a.b` 与 `a_b` 这类不同工具会归一化成同一个 MCP 名，第二个被从 `/tools` 静默删除，导致一个真实（且可能已加入 allowlist 的）工具对 agent 不可见。现在撞名会加稳定的 `__<n>` 后缀消歧；`bridge.mjs` 仍按精确 `_dshName` 回调，执行不受影响。补充回归测试。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.78...v0.4.79

## 0.4.78 (2026-10-29)

### English

- **Refactor(mcp/http): one bounded JSON body reader for every HTTP surface.**
  - Extracted `src/host/read-json-body.ts` and routed both the MCP bridge `/call` and all `/plugins/agy-link/*` web routes through it. Plugin payloads are tiny config JSON; the old unbounded buffer let any local client (including a prompt-injected agy child holding the bridge token) exhaust host memory by streaming a huge POST body. Bodies are now capped (1 MiB for plugin routes, 8 MiB for `/call`) and oversized ones are discarded. Adds focused unit tests for the reader (valid/malformed/array/oversized/stream-error).

### 中文

- **重构(mcp/http)：所有 HTTP 面共用同一个有界 JSON body 读取器。**
  - 抽出 `src/host/read-json-body.ts`，MCP 桥接 `/call` 与全部 `/plugins/agy-link/*` Web 路由统一走它。插件请求体都是很小的配置 JSON，此前的无界缓冲会让任意本地客户端（包括持有桥接 token、被提示词注入的 agy 子进程）用超大 POST body 打爆宿主内存。现在缓冲有上限（插件路由 1 MiB、`/call` 8 MiB），超限直接丢弃。为该读取器补充了针对性单测（正常/非法/数组/超限/流错误）。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.77...v0.4.78

## 0.4.77 (2026-10-29)

### English

- **Security(mcp): harden the loopback endpoint against a token-holding, prompt-injected child.**
  - **Bounded request body** — `/call` now caps the buffered body at 8 MiB and returns **413 `request body too large`** instead of buffering an unbounded payload, so a compromised/injected agy child cannot OOM the host process by streaming huge tool arguments.
  - **Constant-time bearer check** — the shared-secret token is compared with `crypto.timingSafeEqual` (length-guarded) rather than `!==`, removing the timing side-channel.

### 中文

- **安全(MCP)：加固 loopback 端点，防御持有 token、被提示词注入的子进程。**
  - **请求体上限**：`/call` 现在把缓冲上限设为 8 MiB，超限直接返回 **413 `request body too large`**，避免被攻陷/注入的 agy 子进程用超大工具参数把宿主进程内存打爆。
  - **常量时间 token 校验**：共享密钥改用 `crypto.timingSafeEqual`（先校验长度）比对，消除 `!==` 的时序侧信道。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.76...v0.4.77

## 0.4.76 (2026-10-29)

### English

- **Security(mcp): enforce `mcpToolAllowlist` at execution time, not just on `/tools`.**
  - `GET /tools` filtered the served set by `mcpToolAllowlist`, but `POST /call` accepted any tool name (except the internal `run_code`/`agy_ask`). The agy child holds the bridge bearer token, so a prompt-injected or compromised child could `POST /call` for a tool the operator never exposed (e.g. `bash`, `write`) and bypass the allowlist entirely. `/call` now returns **403 `tool not allowed`** for any tool outside a non-empty allowlist, and audit-logs it as `mcp call <tool> [denied: not in allowlist]`. Empty allowlist still means "all non-internal tools" (unchanged).
- **Security(mcp): stop exposing the internal `agy_tool` mirror over the bridge.**
  - The internal-tool filter only excluded `run_code`/`agy_ask`, so the activity-mirror tool `agy_tool` (which replays recorded agy tool activity back into DSH) was listed by `/tools` and executable via `/call` — letting the external agy child re-enter the bridge. The exclusion set is now centralized (`INTERNAL_TOOL_NAMES = run_code, agy_ask, agy_tool`) and enforced identically when listing and when executing, so the two can never drift.

### 中文

- **安全(MCP)：`mcpToolAllowlist` 现在在「执行时」强制生效，而不只是过滤 `/tools` 列表。**
  - 此前 `/tools` 按 allowlist 过滤，但 `POST /call` 只拦内部 `run_code`/`agy_ask`，任意工具名都会被真正执行。agy 子进程本身持有桥接 token，因此被提示词注入或攻陷的子进程可以 `POST /call` 调用运维并未暴露的工具（如 `bash`、`write`），完全绕过 allowlist。现在非空 allowlist 之外的 `/call` 一律返回 **403 `tool not allowed`**，并审计为 `mcp call <tool> [denied: not in allowlist]`。空 allowlist 仍表示「全部非内部工具」（行为不变）。
- **安全(MCP)：不再把内部的 `agy_tool` 镜像工具暴露给桥接。**
  - 内部工具过滤此前只排除 `run_code`/`agy_ask`，导致「活动镜像」工具 `agy_tool`（把 agy 记录的工具活动回放到 DSH）会被 `/tools` 列出、并可经 `/call` 执行，等于让外部 agy 子进程重新进入桥接。现将内部工具集合集中为 `INTERNAL_TOOL_NAMES = run_code, agy_ask, agy_tool`，在「列出」与「执行」两处统一生效，避免两处漂移。

**Full Changelog**: https://github.com/amlyczz/dsh-agy-link/compare/v0.4.75...v0.4.76

## 0.4.75 (2026-10-29)

### English

- **Fix(context-transfer): stop agy's 192,000-byte single-message cap from swallowing the live request.**
  - Measured on agy 1.4.9 (latest; no newer build fixes it): a SINGLE user message is silently truncated to **192,000 UTF-8 bytes** and the cut lands on the **TAIL** — ASCII 300,047 B → 192,000 B kept, CJK 490,864 B → 191,998 B kept, identical for `--input-format stream-json` and `text`. There is no flag, env var, or config key to raise it; the model's 1M window only applies across MANY messages.
  - The old first-contact prompt was `buildDigest(...) + livePrompt`, so an oversized history truncated away the `[end of conversation so far]` marker AND the user's newest question; the model then saw history only, treated the previous turn's instruction as current, and re-ran it (the "ignored my latest message" failure, twice).
  - The live request now leads the prompt (`wrapLiveRequest()` wraps it as `[CURRENT REQUEST …][/CURRENT REQUEST]`), so a tail cut can only discard background.
  - **Byte-aware budget**: `buildDigest(messages, fromIdx, maxChars, { maxBytes, maxLineBytes, includeTaskLine })` now trims by UTF-8 bytes (oldest turns dropped first, 40 KB per-line cap), never splitting a code point.
- **Feat(context-transfer): deliver oversized history as a file reference instead of inlining it.**
  - Above `contextTransferFileAboveBytes` the digest is written to `<stateDir>/context-transfer/<session>-<ts>.md`, the prompt keeps only the path, and the directory is exposed with `--add-dir` so agy pages through it with `read_file` — the first path that actually uses the model's 1M-token window. Verified live: a 368 KB .md was read and answered correctly from a 300 B prompt.
  - Sending guard: prompts over 180,000 B are tail-trimmed with a log line, so agy's silent truncation can never fire.
  - New config: `contextTransferMaxBytes` (150000), `contextTransferFileAboveBytes` (55000), `contextTransferFileMaxBytes` (2000000).
- **Test**: byte-ceiling digest, live-request-first assembly, file-referenced context transfer (3 new cases); `resolveConfig` proxy test now isolates `DSH_HOME` so its assertion no longer depends on the operator's real `runtime-overrides.json`.

### 中文

- **修复（上下文注入）：不再让 agy 的 192,000 字节单条消息上限吞掉当前提问。**
  - agy 1.4.9（已是最新，升级无解）会把**单条用户消息**静默截断到 **192,000 UTF-8 字节**，且**从尾部切**：ASCII 300,047 B → 保留 192,000 B；中文 490,864 B → 保留 191,998 B；`--input-format stream-json` 与 `text` 结果一致。没有 flag / 环境变量 / 配置键可调；1M 上下文只对**多条消息**生效。
  - 旧的首包拼法是 `buildDigest(...) + 当前提问`，历史一大就把 `[end of conversation so far]` 和用户最新提问一起切掉，模型只看到历史、把上一轮指令当新任务重做（“忽略我最新消息”两次事故的同一死法）。
  - 现在**当前请求前置**（`wrapLiveRequest()` 包成 `[CURRENT REQUEST …][/CURRENT REQUEST]`），尾截断最多只丢背景。
  - **字节预算**：`buildDigest` 新增 `{ maxBytes, maxLineBytes, includeTaskLine }`，按 UTF-8 字节裁剪（先丢最老轮次，单条 40KB 上限），且不切断多字节字符。
- **新增（上下文注入）：超长历史改为文件引用，不再内联。**
  - 超过 `contextTransferFileAboveBytes` 时把 digest 写入 `<stateDir>/context-transfer/<session>-<ts>.md`，prompt 只保留路径，并通过 `--add-dir` 暴露目录，让 agy 用 `read_file` 分页读取 —— 这是真正吃满 1M 上下文的路径。实测：368 KB 的 .md 由 agy 读取后正确回答，prompt 仅 300 B。
  - 发送前兜底：超过 180,000 B 的 prompt 裁尾并记日志，永不触发 agy 的静默截断。
  - 新增配置：`contextTransferMaxBytes`(150000)、`contextTransferFileAboveBytes`(55000)、`contextTransferFileMaxBytes`(2000000)。
- **测试**：字节上限 digest、当前请求前置装配、文件引用上下文（新增 3 例）；`resolveConfig` 代理测试改为隔离 `DSH_HOME`，不再依赖运维机器上真实的 `runtime-overrides.json`。

## 0.4.74 (2026-10-28)

### English

- **Feat(warmup): opt-in 7-day weekly quota auto-warmup and manual pre-warming (PR #60).**
  - `WarmupService` activates an idle account's weekly reset timer with a minimal `loadCodeAssist` + one-token `generateContent` probe, only when the weekly bucket is explicitly full and its reset instant has passed (or the bucket is genuinely cold).
  - Adds "Warmup" buttons to the account card and console header. `autoWarmup` (env `DSH_AGY_AUTO_WARMUP`) defaults to **false**: enabling it scans every 5 minutes with 1.5–3s jitter, a 30-minute failure backoff, and skips accounts in cooldown / auth quarantine.
  - Hardened before release: a missing `weeklyFraction` is treated as unknown (never 100%), `cloudaicompanionProject` accepts both string and `{id}` shapes and never falls back to a foreign project id (the old `bamboo-precept-lgxtn` fallback produced 403s), malformed request bodies can no longer fan out to all accounts, and the scheduler cannot overlap itself.
- **Fix(mcpBridge): pass the required abort signal to bridged tool calls (PR #57).**
  - Every bridged `/call` creates an `AbortController`, passes `signal` to `tools.execute()` (DSH declares it required; tools reading `exec.signal` previously died with `Cannot read properties of undefined (reading 'aborted')`), and aborts when the MCP client goes away.
  - Session keys resolve in both shapes: `session-<uuid>` for top-level web sessions and bare `<uuid>` for sub-agent/fork sessions. A resolvable bare id is never rewritten; only a miss retries with the `session-` prefix.
- **Feat(mcpBridge): audit-log every bridged call (PR #58).**
  - Each `/call` logs `mcp call <tool> [<outcome>] <ms>` through the plugin logger (journald), with the caller class and failure text. Arguments are never logged.
- **Docs(mcpBridge): DSH `send_message` can be bridged (PR #58, issue #59).**
  - `send_message` is not restricted: add it to `mcpToolAllowlist` and call it explicitly on the `dsh-tools-<port>` MCP server. The DSH sub-agent footer names agy's native tool, which cannot resolve DSH agent ids — root cause is upstream in `@deepseek-ai/dsh-subagent`; `agent_teams_send_message` remains the reliable path for agy members.
- **Fix(client): isolate the console overlay to eliminate scroll flicker at the root.**
  - The Antigravity console is a full-viewport overlay that neither froze the page behind it nor suspended the plugin's global DOM scanners, and its backdrop carried a full-viewport `backdrop-filter: blur()`. Every frame of motion behind it (wheel/inertia scrolling, the modal's 3s status polling, scanner DOM injection) was re-sampled through the GPU filter and re-laid-out → the recurring "打开控制台后滚动闪屏" root cause.
  - Removed the full-viewport backdrop blur (stable `rgba` dim instead), added an explicit overlay-isolation contract (`agyModalStore.setOpen()` toggles `html.agy-modal-open`, which locks `[data-conversation-scroll]` with `overflow:hidden` and contains overscroll), and routed decisions/images/reasoning/mermaid scanners through `isInteractionLocked()` (scroll OR overlay) with a catch-up scan on resume and cleanup on teardown.
  - Regression tests pin the contract: no full-viewport `backdrop-filter`, the scroller is locked while the overlay is open, and all four scanners gate on `isInteractionLocked()`.

### 中文

- **新增（warmup）：7 天周配额自动预热与手动预热（opt-in，PR #60）。**
  - `WarmupService` 只在周额度明确满额且已到重置时间（或确实处于冷启动）时，发送一次极小的 `loadCodeAssist` + 单 token `generateContent` 探活，提前激活 7 天计时器。
  - 账号卡片与顶栏新增「预热」按钮。`autoWarmup`（环境变量 `DSH_AGY_AUTO_WARMUP`）默认 **false**；开启后每 5 分钟巡检一次，带 1.5–3s 随机抖动、30 分钟失败退避，并跳过冷却中/需重新认证的账号。
  - 发版前加固：缺失 `weeklyFraction` 一律视为未知（不再当成 100%）；`cloudaicompanionProject` 同时兼容字符串与 `{id}` 结构，且不再回退到外部共享 project id（旧的 `bamboo-precept-lgxtn` 回退会 403）；畸形请求体不会触发全账号预热；调度器不会自我重叠。
- **修复（mcpBridge）：为桥接工具调用补上必需的 abort signal（PR #57）。**
  - 每次桥接 `/call` 创建 `AbortController`，把 `signal` 传给 `tools.execute()`（DSH 声明为必填；此前读取 `exec.signal` 的工具会抛 `Cannot read properties of undefined (reading 'aborted')`），并在 MCP 客户端断开时中止。
  - 会话 key 两种形态都能解析：顶层 Web 会话为 `session-<uuid>`，子代理/fork 会话为裸 `<uuid>`；能直接解析的裸 id 绝不会被改写，只有未命中时才重试 `session-` 前缀。
- **新增（mcpBridge）：每次桥接调用记审计日志（PR #58）。**
  - 每次 `/call` 通过插件日志（journald）输出 `mcp call <工具> [<结果>] <毫秒>`，含调用方类别与失败信息，**不记录参数**。
- **文档（mcpBridge）：DSH 的 `send_message` 可被桥接（PR #58，issue #59）。**
  - `send_message` 不受限制：把它加进 `mcpToolAllowlist`，在 `dsh-tools-<port>` 这个 MCP server 上显式调用即可。DSH sub-agent footer 指向的是 agy 原生工具，无法识别 DSH agent id——根因在 `@deepseek-ai/dsh-subagent` 上游；agy 成员仍应使用 `agent_teams_send_message` 上报。
- **修复（client）：从根因消除「打开 Antigravity 控制台后滚动闪屏」。**
  - 控制台是全屏浮层，却既没有冻结背后页面，也没有暂停插件自身的全局 DOM 扫描器，且遮罩带全屏 `backdrop-filter: blur()`。浮层背后的一切移动/重绘（滚轮/惯性滚动、控制台每 3s 状态轮询、扫描器注入）都会每帧被 GPU 滤镜重新采样并重新布局 → 即闪屏根因。
  - 移除全屏遮罩模糊（改用稳定的 `rgba` 半透明遮罩）；建立显式「浮层隔离契约」：`agyModalStore.setOpen()` 切换 `html.agy-modal-open`，锁定 `[data-conversation-scroll]`（`overflow:hidden`）并阻断滚动链；decisions/images/reasoning/mermaid 四个扫描器统一走 `isInteractionLocked()`（滚动中或浮层打开），关闭后补扫一次，卸载时清理锁类。
  - 回归测试锁定契约：全屏遮罩不得再出现 `backdrop-filter`、浮层打开时滚动容器必须锁定、四个扫描器必须走 `isInteractionLocked()`。

## 0.4.73 (2026-10-27)

### English

- **Fix(digest): preserve chronological order in conversation digest and prevent latest task misplacement.**
  - `buildDigest()` previously placed the latest user task at the top of the digest array before appending older history (`kept.push(taskLine)` followed by `kept.push(...keptOther)`), completely inverting the digest timeline. Agy received the newest request at the beginning of the context and the previous turn's request/response at the bottom, leading the model to treat the previous turn as the freshest instruction and ignore the new request.
  - Corrected assembly order so historical messages precede the latest task (`[...keptOther, taskPart]`) while preserving priority budget reservation for the latest task.
- **Fix(sessions): prevent false-positive compaction detection from dropping healthy conversation bindings.**
  - `adapter.ts` previously invalidated the session binding whenever `messages.length < binding.lastMessageCount`. Minor fluctuations in message counts (e.g. 1-2 messages dropped by telemetry filtering or message store pruning after reconnection) falsely triggered compaction detection, deleting the valid agy session binding and forcing an unnecessary full-context digest re-seed.
  - Introduced threshold-based compaction detection: true compaction requires substantial history reduction (e.g. drop by >20% or down to <=4 messages), while minor fluctuations only adjust the message watermark without invalidating the agy conversation.

### 中文

- **修复（digest）：修复会话摘要时间线逆序导致的“最新任务被历史覆盖/失忆”缺陷。**
  - 此前 `buildDigest()` 为给最新用户任务预留空间，先将任务推入数组首位，再追加其余历史记录（`kept.push(taskLine)` 后跟 `kept.push(...keptOther)`），导致摘要内部时间线颠倒：最新任务被排在最开头，而上一轮的指令与回复出现在历史摘要最末尾。agy 接收后将末尾上一轮历史误判为最新要求，进而忽略了用户的最新输入。
  - 修正组装顺序，保证早期历史在前、最新任务在后（`[...keptOther, taskPart]`），同时保留优先为最新任务分配字符配额的设计。
- **修复（sessions）：消除 Compaction 压缩检测假阳性，防止健康会话绑定被误删。**
  - 此前一旦 `messages.length < binding.lastMessageCount` 即判定为历史压缩并清空绑定。当会话闲置重新激活时，遥测过滤或消息存储微调导致的消息数微小减少（如减少 1~2 条）会误触发该逻辑，彻底删除原有的 agy 会话绑定并退化为全量摘要重放。
  - 引入梯度阈值判定：仅在历史大幅度缩减（如减少超 20% 或缩减至 4 条以下）时才判定为 Context Compaction，微小消息变动仅校准水位标尺，避免误断开底层长会话。

## 0.4.72 (2026-10-27)

### English

- **Fix(mcpBridge): publish MCP config to the agy 1.4+ registry and carry caller identity (Issue #55, PR #56).**
  - `writeMcpConfig()` previously wrote `<workspace>/.mcp.json`, but `agy` 1.4+ loads MCP servers exclusively from `~/.gemini/config/mcp_config.json` (and per-account `.gemini` sandboxes), causing bridged tool calls to fail with `No MCP servers configured`.
  - Added multi-target publishing supporting the global registry, isolated account homes, and workspace scopes (`mcpConfigScope: 'global' | 'workspace' | 'both'`, plus `mcpConfigPath` override).
  - Port-keyed entries (`dsh-tools-<port>`) prevent collisions between multiple DSH hosts sharing the registry, with clean atomic LIFO restoration on disposal.
  - Exported `DSH_MCP_SESSION` to the agy child process and forwarded it as `X-DSH-Session` to resolve the calling agent, fixing `agent_teams tools require a calling agent (exec.agent was undefined)`.
- **Fix(credential-slot): eliminate line-barging and concurrent holder race condition in `AsyncMutex`.**
  - Identified and resolved a critical race condition where releasing the mutex dropped `holders` to 0 before the scheduled microtask ran, allowing synchronous callers to barge ahead and grant multiple concurrent holders simultaneously.
  - Implemented direct ownership handoff without dropping holder count when waiters are queued, guaranteeing strict mutual exclusion and FIFO queueing under high concurrency.
- **Fix(client): eliminate session console first-open flicker.**
  - Session status badge now claims primary modal host synchronously on mount, preventing asynchronous portal remount flicker.
  - Status polling now gracefully relaxes to a 15s interval when idle to keep the cache warm, with complete timer cleanup upon client context disposal.
- **Fix(mermaid): prevent Dagre 0x0 / 16x16 collapsed SVG artifacts.**
  - Render Mermaid diagrams without an unattached mount container so viewport metrics measure accurately, and detect/heal empty or collapsed SVGs.
- **Fix(keychain): provision isolated macOS Keychain on account creation.**
  - Automatically provisions isolated login keychains when adding account slots or committing staging accounts on macOS, avoiding SecurityAgent system prompts.

### 中文

- **修复（mcpBridge）：发布 MCP 配置至 agy 1.4+ 实际读取的注册表并携带调用者身份（Issue #55，PR #56）。**
  - 此前 `writeMcpConfig()` 仅写入工作区 `.mcp.json`，而 `agy` 1.4+ 仅从 `~/.gemini/config/mcp_config.json`（及子账号 `.gemini` 沙箱）加载 MCP 服务，导致会话提示 `No MCP servers configured`。
  - 支持多目标发布（全局注册表、多账号隔离主目录及工作区范围，提供 `mcpConfigScope: 'global' | 'workspace' | 'both'` 及 `mcpConfigPath` 覆盖配置）。
  - 每个桥接实例按端口隔离服务键名（`dsh-tools-<port>`），防止多实例覆盖，并在退出时原子化恢复原有内容。
  - 会话生成时将 `DSH_MCP_SESSION` 注入子进程环境，经由桥接脚本转发为 `X-DSH-Session` 请求头，在宿主端通过 `agents` 服务解析调用者身份，彻底解决 `agent_teams tools require a calling agent (exec.agent was undefined)`。
- **修复（credential-slot）：消除 `AsyncMutex` 的插队竞争与并发持有者缺陷。**
  - 对抗性审计发现：旧实现中 `releaseOne()` 先将 `holders` 归零后通过 `queueMicrotask` 唤醒等待者，在此微任务微小窗口内同步调用的 `acquire()` 会发生插队并导致两个调用者同时进入临界区。
  - 改造为排队时直接所有权移交机制（Direct Handoff），保证严格互斥与 FIFO 先入先出顺序，消除测试套件偶发的 flake。
- **修复（client）：消除控制台首次打开时的宿主交接闪烁。**
  - 会话状态角标在挂载时同步声明主宿主身份，消除异步交接导致的状态闪烁与 Portal 重新渲染。
  - 状态轮询在无激活视窗时平滑降频至 15 秒保活缓存，并在客户端插件卸载时完整清理定时器。
- **修复（mermaid）：修复离屏/虚拟容器中 Dagre 测绘产生的 16x16 / 0x0 折叠 SVG。**
  - 避免将尚未有几何尺寸的容器传递给 Mermaid 渲染，结合 `isInvalidOrCollapsedSvg` 智能识别并修复空图或折叠伪影。
- **修复（keychain）：在 macOS 账号槽位创建与提交时即时初始化独立 Keychain。**
  - 避免 macOS SecurityAgent 在后续刷新凭据或打开终端时弹出系统钥匙串确认弹窗。

## 0.4.71 (2026-10-27)

### English

- **Fix: restore Argon quota reporting for isolated Pro-tier accounts (PR #54 regression).**
  - PR #54 established that retrieveUserQuotaSummary with the agy User-Agent returns the separate Gemini 4 Argon quota group for accounts on paid Pro/Ultra plans.
  - Removed premature clearQuotaFamily(account.id, 'argon') in readCliUsageFamilies fast-reject branches, allowing isolated accounts to receive authentic Argon quota from Google's REST API.
  - Stale/orphaned Argon entries on free-tier accounts are now cleared cleanly when an authoritative summary (CLI or REST) succeeds without an Argon quota group.
- **Feat(quota): organic randomized jitter on sequential multi-account polling.**
  - Replaced the fixed 2000ms sleep between account checks with an organic 2000ms~3500ms randomized jitter delay (staggerJitterMs), avoiding rigid clock-tick request signatures against upstream endpoints.
- **Fix: every pool row displayed the same account's quota (2026-10-26 report).**
  - Root cause: agy resolves its credential from the platform keystore (Windows Credential Manager, macOS Keychain, Linux Secret Service) BEFORE the per-HOME token file, and that store is a single per-user entry. Handing an isolated HOME to agy -p /usage therefore does not isolate the identity — the CLI always answers for the store's owner, so CLI-first polling filed the owner's numbers under every secondary row (all four rows showed 97% / 55% / 56% with identical reset instants).
  - The CLI is now scoped to the account that can actually own that store, and everything else takes the REST path, which signs with each account's own token file and runs concurrently on every platform.
  - Isolated accounts are rejected BEFORE any keystore read, so a poll no longer pays a PowerShell cold start per account; the owner itself is still proven by sameCredentialGrant, because a running secondary temporarily holds the slot and a CLI read would then return that secondary's numbers.

### 中文

- **修复：恢复子账号（如 Pro 订阅账号）的 Argon 额度显示（PR #54 回归）。**
  - PR #54 证明了发送 agy User-Agent 时，Google REST API retrieveUserQuotaSummary 会正常返回 Pro/Ultra 账号独立的 Gemini 4 Argon 额度组。
  - 移除了 readCliUsageFamilies 快速拒绝分支中对 argon 的误清理，子账号回落走 REST 时可完整展示其真实的 Argon 额度。
  - 免费账号或降级账号上残留的伪 Argon 额度，现在由权威汇总（CLI 或 REST 成功返回且不含 Argon 组）统一精准清理。
- **功能（quota）：多账号顺序轮询增加有机随机抖动。**
  - 账号间的固定 2000ms 错峰间隔升级为 2000ms~3500ms 随机抖动（staggerJitterMs），避免向 Google Cloud Code 发送过于机械刻板的定频网络请求。
- **修复：号池每一行都显示了同一个账号的额度（2026-10-26 反馈）。**
  - 根因：agy 解析凭据时**优先读系统钥匙串**（Windows 凭据管理器 / macOS Keychain / Linux Secret Service），且该存储是「每个 OS 用户只有一条」。因此给 agy -p /usage 一个隔离 HOME 并不能隔离身份——CLI 永远回答存储主人的额度，CLI 优先轮询就把主人的数字写进了每个子账号行（四行全部 97% / 55% / 56%，重置时刻完全相同）。
  - 现在 CLI 只用于「真正能拥有该存储」的那个账号，其余账号全部走 REST —— 用各自的 token 文件签名，全平台并发执行。
  - 隔离账号在**读取钥匙串之前**就被快速拒绝，轮询不再为每个账号付一次 PowerShell 冷启动；持有者本身仍要过 sameCredentialGrant 校验，因为子账号运行期间会临时占用该槽，此时 CLI 会返回子账号的数字。

## 0.4.70 (2026-10-25)

### English

- **Fix: the 5-hour quota row showed the weekly numbers (2026-10-22 report).**
  - `fetchAvailableModels` returns a per-model `quotaInfo` with NO window label. For some accounts it carries the 5-hour bucket, for others the WEEKLY bucket: live `daoxzeex@gmail.com` reported `0.1736 / reset 2026-10-24T18:19:18Z` on every Gemini model, which is exactly the weekly bucket of `retrieveUserQuotaSummary`.
  - The merge took "the lowest remaining across all sources" and filed it into the family 5-hour slot, so the GUI painted `5-hour quota 19% / Weekly 19%` with the SAME weekly reset on both rows (the filed screenshot) while the account actually had 82% of its 5-hour quota left.
  - The reset instant now decides the window (`sameQuotaWindow`, 5-minute tolerance): a reading that matches the summary weekly reset tightens ONLY the weekly row; one that matches the 5-hour reset tightens the 5-hour row; an unmatchable reading keeps the old conservative behaviour. Eligibility is unchanged — the weekly row still drives the 5% drain check.
- **Fix: a queued turn no longer looks frozen for 15 minutes.**
  - Windows has ONE machine-global agy credential slot, so sessions serialize: a healthy long run in one workspace made two other sessions sit with a completely empty transcript for `dispatchTimeoutMinutes` (15m) and then silently re-queue for another cap — indistinguishable from a hang (2026-10-22: the promo-tcn sessions, while a 15-minute run in another project held the slot).
  - The wait now streams a session-visible `[agy] waiting for the agy credential slot …` line into the transcript, with an escalating cadence (20s → 60s → 3m → 9m) so even a 15-minute queue leaves a handful of lines. Re-queues after a cap are announced too.
  - A generator abandoned while waiting (Stop / stream closed) now hands a late grant back instead of leaking a concurrency slot.
- **Fix: the machine-wide credential slot is held only until agy has READ it — different accounts now run concurrently.**
  - Measured on agy 1.4.3 with a live 14-minute run: print mode resolves its credential ONCE at startup (`printmode.go:403 "not authenticated, trying silent auth"` → `:405 "silent auth succeeded"` at +3.2s) and performs zero further token/auth work for the rest of the run. Holding the Windows slot for the whole run was pure serialization, and it is what parked the 2026-10-22 promo-tcn sessions for 15 minutes behind another project's run.
  - `armSlotHandoff` releases the lease on the child's FIRST output line (45s ceiling for a slow startup, run-end fallback, idempotent), while the identity is still installed under the mutex immediately before each spawn — so a later switcher cannot change what an already-started run read.
  - `JETSKI_OAUTH_TOKEN` (the only env-based credential route in the binary) was probed with a bogus token: the run still authenticated from the keyring, so true per-process injection remains unavailable upstream. Recorded in KNOWN-GAPS with the measurement.
- **Fix: a rejected credential-slot write now refuses the run instead of billing the account that happens to be installed.**
  - The Windows write is a PowerShell cold start that compiles a C# P/Invoke shim; its old 8-second ceiling made it time out and return `false` **without touching the slot** on a loaded machine (reproduced 2026-10-23: delete then write reported false and left the slot empty). All four install sites ignored that boolean, so the next spawn authenticated as the PREVIOUS account — silent cross-account quota spend, the exact corruption class the module exists to prevent.
  - Install sites now verify the write (one retry, then `SlotUnavailableError` → the turn fails visibly); teardown/restore paths log loudly instead of failing a finished turn. Writes get a 30s ceiling; reads stay at 8s because they sit on the poll path.
  - New test: a write that always reports false refuses the run, leaves the slot untouched and does not leak the mutex.

### 中文

- **修复：5 小时额度行显示成了周额度（2026-10-22 反馈）。**
  - `fetchAvailableModels` 的 per-model `quotaInfo` 不带窗口标签：有的账号返回 5 小时桶，有的账号返回**周**桶（实测 `daoxzeex@gmail.com` 每个 Gemini 模型都返回 `0.1736 / reset 2026-10-24T18:19:18Z`，正是 `retrieveUserQuotaSummary` 里的周桶）。
  - 旧合并逻辑「取所有来源里最低的余量」把它塞进了 5 小时行，界面于是显示 `5 小时额度 19% · 周额度 19%`、两行 reset 完全相同（反馈截图），而该账号 5 小时其实还剩 82%。
  - 现在由 reset 时刻判定窗口归属（`sameQuotaWindow`，5 分钟容差）：命中周 reset 的读数只收紧周行；命中 5 小时 reset 的收紧 5 小时行；无法判定的读数保持原有保守行为。可用性判定不变——周行依旧参与 5% 耗尽检查。
- **修复：排队中的回合不再看起来卡死 15 分钟。**
  - Windows 只有一个全局 agy 凭据槽，会话之间必须串行：另一个工作区一次正常的长任务就能让其它会话的转录区**整整 15 分钟一片空白**（`dispatchTimeoutMinutes`），随后再静默重排一轮——和卡死无法区分（2026-10-22 的 promo-tcn 两个会话就是被另一个项目 15 分钟的运行挡住）。
  - 等待期间现在会向会话流里写入可见的 `[agy] 正在等待 agy 凭据槽 …` 提示，节奏递增（20s → 60s → 3m → 9m），15 分钟排队也只留几行；超时重排同样会写明。
  - 等待中被 Stop / 关流放弃的请求，现在会把迟到的许可归还，而不是漏掉一个并发槽。
- **修复：全局凭据槽只占用到 agy 读完凭据为止——不同账号现在可以真正并发。**
  - 实测 agy 1.4.3 一次 14 分钟的运行：print 模式只在启动瞬间解析一次凭据（`printmode.go:403` 未认证 → `:405` silent auth 成功，+3.2 秒），之后 14 分钟**再无任何 token/auth 操作**。把 Windows 全局槽占满整个 run 纯属多余串行——2026-10-22 的 promo-tcn 两个会话正是被另一个项目那 14 分钟的运行堵了 15 分钟。
  - 新增 `armSlotHandoff`：在子进程输出**第一行**时立刻交还租约（启动慢则 45 秒上限、run 结束兜底、幂等），而身份安装依旧在每次 spawn 前、在互斥锁内完成，因此后来的切换不可能改变已启动 run 读到的凭据。
  - 二进制里唯一的进程级凭据入口 `JETSKI_OAUTH_TOKEN` 已用假 token 实测：仍然从系统 keyring 认证成功，说明上游还不支持真正的进程级注入；该结论连同测法已写入 KNOWN-GAPS。
  - 补充实测：**把全局凭据条目删掉后，agy 确实会改读家目录凭据文件**（假 token → `UNAUTHENTICATED 401`）。但 keyring 在写入侧同样优先（`Failed to save token to keyring, falling back to file`），任何一次成功运行都会把全局条目写回来，所以"永久空槽 + 纯文件隔离"仍不成立；凭据隔离目前只是读取侧能力。
- **修复：凭据槽写入被拒绝时，拒绝启动，而不是用"当前碰巧装着"的账号去计费。**
  - Windows 侧写入是一次 PowerShell 冷启动（Add-Type 编译 C# P/Invoke），旧实现的 8 秒上限在机器繁忙时会**超时并返回 false，而槽位根本没被改动**（2026-10-23 实测：删除后再写入返回 false，槽位保持空）。四个安装点都没检查这个布尔值，于是紧接着的 spawn 会以**上一个账号**的身份认证 —— 静默跨账号扣额度，正是本模块要防的那类污染。
  - 现在安装点会校验写入（失败重试一次，仍失败则抛 `SlotUnavailableError`，让这一轮可见地失败）；收尾/恢复路径改为大声告警而不毁掉已完成的轮次。写入超时提到 30 秒，读取保持 8 秒（在轮询路径上）。
  - 新增测试：写入恒返回 false 时必须拒绝运行、槽位保持原状、互斥锁不泄漏。

## 0.4.69 (2026-10-23)

### English

- **Feat: Google risk-control hardening and CLI-first quota architecture.**
  - Implemented CLI-first quota detection via official `agy -p /usage`: 100% genuine Go TLS fingerprint and client handshake, eliminating Node.js-level direct REST calls (`v1internal:retrieveUserQuotaSummary`) that trigger JA3/JA4 fingerprint mismatch warnings.
  - Purged internal test endpoints (`daily-cloudcode-pa.sandbox.googleapis.com` and `autopush-cloudcode-pa.sandbox.googleapis.com`) from `AGY_ENDPOINTS` to prevent sandbox probe alarms on consumer accounts.
  - Token refresh is fully delegated to the native `agy` CLI Go runtime; Node.js host process no longer issues direct refresh requests to `oauth2.googleapis.com/token`.
  - Background quota polling interval widened from 15m to 60m (`quotaPollIntervalMs: 60m`), and account polling incorporates a 2-second stagger sleep to avoid simultaneous process bursts.
- **Feat: Full concurrency on Windows credential slot via global primary account alignment (Scheme A).**
  - Resolved Windows single-slot mutex serialization: concurrent sessions align to the current primary healthy candidate, hitting the `parallelSameAccount: true` fast path for 100% lock-free concurrency across sessions.
  - Single-direction migration to the next candidate only occurs when the active account encounters a 429 quota exhaustion.
- **Feat: Two-tier dual-loop test framework aligned with academic-agent & test suite speedup.**
  - Introduced `pnpm run test:fast` (powered by `scripts/fast-test.mjs`) for inner TDD vibe loops (0.5s~5s), running only Git-affected test files or specified module keywords (`pnpm run test:fast <keyword>`).
  - Tuned simulated asynchronous delay timers in `test/adapter.test.ts` and `fake-agy.mjs` from 5000ms/8000ms down to 300ms/400ms, speeding up adapter unit test execution by ~4x.
- **Feat: Scroll guard & tool view expansion state persistence.**
  - Added `scroll-guard.ts` to suspend DOM mutations and heavy scans (decisions, images, reasoning, mermaid) during active scrolling and smooth momentum settling.
  - Preserved user expanded/collapsed tool card states across TanStack Virtualizer dynamic remount cycles.

### 中文

- **新功能：针对 Google 敏感风控强化防护与 CLI 优先配额体系。**
  - 配额查询全面转向官方 `agy -p /usage` 解析：100% 走官方原生 Go 二进制握手与正规 TLS 指纹，消除 Node.js 层使用 `undici` 直接裸调 Google 内部 `v1internal` 接口带来的 JA3/JA4 客户端指纹断层风险。
  - 从 `AGY_ENDPOINTS` 中彻底移除 `daily-cloudcode-pa.sandbox.googleapis.com` 与 `autopush-cloudcode-pa.sandbox.googleapis.com` 内部测试端点，杜绝异常沙箱端点探测对正式 Google 账号的风控隐患。
  - OAuth 令牌刷新完全交由 `agy` 官方 Go 运行时在日常使用中原生完成，Node.js 宿主停止主动向 `oauth2.googleapis.com/token` 发送换票请求。
  - 默认后台巡检周期放宽至 60 分钟（`quotaPollIntervalMs: 60m`），多账号后台轮询增加 2 秒错峰休眠，避免瞬时并发拉起 CLI 进程造成的系统负载颠簸。
- **新功能：Windows 凭证槽位并发性能全面解锁（方案 A：全局主导账号收敛）。**
  - 解决 Windows 系统下因全局唯一定制凭证槽位 `gemini:antigravity` 导致的跨 Session 串行卡顿问题：所有会话默认对齐到号池主导活跃健康账号，命中 `parallelSameAccount: true` 快速通道，实现跨会话 100% 无锁全并发执行。仅当主导账号 429 配额耗尽时，全局指针单向整体迁移至下一账号。
- **新功能：对齐 academic-agent 的两级双环极速测试架构与用例调优。**
  - 新增 `pnpm run test:fast` 极速内环测试工具（`scripts/fast-test.mjs`），实现基于 Git 变动的秒级精准回归（0.5s~5s）以及按模块关键字直跑（`pnpm run test:fast <keyword>`）。
  - 优化 `adapter.test.ts` 与 `fake-agy.mjs` 中的异步等待延迟（由 5000ms/8000ms 降至 300ms/400ms），单测执行速度提升近 4 倍，保障日常开发极速反馈心流。
- **新功能：页面平滑滚动守卫与工具卡片展开状态持久化。**
  - 增加 `scroll-guard.ts` 滚动守卫机制，在用户主动滚屏及平滑滑动期间挂起 DOM 探测（decisions/images/reasoning/mermaid），彻底杜绝滚屏时内容突变抖动与闪烁。
  - 工具卡片折叠/展开状态跨 TanStack-Virtual 虚拟列表重新挂载自动持久化保留（`expandedToolBlockKeys`）。

## 0.4.68 (2026-10-23)

### English

- **Feat: Dynamic model picker reflects active account eligibility (Gemini 4 Argon isolation).**
  - Accounts in the pool now discover and cache models independently (`ModelCatalog` keyed by `accountId`).
  - When switching the active account in the UI or pool, the DSH composer model picker automatically refreshes (`llm/adapters-updated`).
  - If the active account lacks Argon access (free/standard tier), `gemini-4-argon` is dynamically excluded from the picker to prevent generation errors. When an account with Pro/Ultra subscription is active, Argon models are immediately restored.
- **Fix: Eliminate page scrolling and violent screen flickering in Antigravity client.**
  - Root cause: In `src/client/decisions.ts`, decision chip toolbar was repeatedly injected into TanStack-Virtual dynamic measurement containers because container-level marker `data-agy-decisions-scanned` was checked but never set, and re-rendering reconstructed heading nodes. The item height expansion triggered scroll position adjustments, which caused a re-render and re-injection flywheel.
  - In addition, settings nav row `MutationObserver` watched the entire subtree including `characterData` and re-triggered on its own marker writes without an attribute filter, and account button busy states repainted the entire account list instead of scoping to the target account.
  - Resolved with container-level idempotence guards (`data-agy-decisions-scanned` written before mutation), pre-checking existing toolbar containers, filtering nav mutation observer strictly to marker attribute changes, and scoping button busy states and shimmer animations to target accounts.
- **Fix: Send agy CLI User-Agent in quota requests so Argon quota group is returned (PR #54, Fixes #53).**
  - Google's Cloud Code backend requires a genuine `agy` CLI User-Agent header (format `Antigravity/<version> (darwin; arm64)`) to return the `Gemini 4 Argon` quota bucket in `retrieveUserQuotaSummary`. Without this header, only generic Gemini and 3P groups were returned.
  - Quota service now detects the installed `agy` CLI version and passes the proper User-Agent header in HTTP requests. When an account transitions or drops dedicated groups, obsolete cooldowns and stale last-known-good entries are cleanly evicted.
- **Fix: DSH Host 100% CPU busy loop on macOS caused by copying active SQLite WAL files (Fixes #52).**
  - Root cause: `loadAgyDbData()` previously copied `conversation.db`, `-wal`, and `-shm` to a temporary directory before querying tool step parameters and model thoughts. On macOS (and other BSD-derived libuv platforms), when an active SQLite WAL file is checkpointed or truncated to 0 during `copyFile`, libuv's `uv_fs_copyfile` enters an infinite busy loop in a worker thread, causing the Host process to permanently consume 100% of a CPU core.
  - Solution: Replaced file copying with direct SQLite reads (`node:sqlite` DatabaseSync with `readOnly: true`, falling back to `sqlite3` CLI with `-cmd ".timeout 2000" -cmd "PRAGMA query_only = ON;"`). SQLite's native WAL architecture provides atomic, consistent MVCC read snapshots concurrently with active writers without blocking or file-copying races.
  - Added regression test covering active WAL querying, WAL truncation/checkpointing during active use, sqlite3 CLI fallback, and zero-byte database handling.
- **Fix: Transport failures outlast a real egress outage, and no longer rotate a shared-egress pool.**
  - Live case (2026-10-21 16:34–16:48): the machine's proxy answered `CONNECT 200` and then killed TLS for ~14 minutes. Every `agy` run on every account died in its startup probe with `Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF`, which agy wraps as `Eligibility check failed: …`. DSH retried twice inside ~4 seconds and gave up — while the Antigravity desktop's own language server simply kept retrying and recovered.
  - Transport (`NETWORK`) failures now state their own backoff via `providerRetryAfterMs`: **5s → 15s → 30s** for consecutive failures in one session, reset on success or any non-transport failure, and treated as fresh after 10 minutes of quiet. `providerRetryPolicy` grew to 3 retries with `maxDelayMs: 45s` (the retry plugin *drops* a retry whose requested delay exceeds that cap, so it must sit above the longest transport delay).
  - A transport failure is only account-scoped when accounts leave through **different** proxies. With a single shared egress (every account on the config/system proxy, including pool accounts seeded with a copy of the system proxy) the retry stays on the current account: the sticky pointer is not advanced, the conversation binding is kept, and the account-rotation budget stays available for real quota/eligibility hops. The in-step failover of a settled recording also skips the budget without changing accounts.
  - Non-transport retries keep their 2s/4s starting schedule; nothing else about classification (AUTH vs NETWORK vs ELIGIBILITY) changed.

### 中文

- **新功能：模型选择框按当前活动账号资格动态隔离（Gemini 4 Argon 自动感知）。**
  - 号池内账号支持按账号独立发现并缓存模型目录（`ModelCatalog` 按 `accountId` 隔离）。
  - 在前端或号池切换当前活动账号后，DSH 输入框模型选择列表即时联动刷新（`llm/adapters-updated`）。
  - 若当前活动账号无 Argon 权限（标准/免费层），输入框模型列表中自动剔除 `gemini-4-argon`，防止误选调用报错；当切回 Pro/Ultra 订阅账号时，Argon 模型自动呈现。
- **修复：解决 Antigravity 插件设置及历史页面来回滚动疯狂闪屏问题。**
  - 根因定位：在 `src/client/decisions.ts` 中，决策按钮增强器容器级标记 `data-agy-decisions-scanned` 此前只读未写，且在 TanStack-Virtual 动态虚拟列表中，重新挂载渲染会重建 heading 节点。工具条反复注入导致项高度变化，进而触发虚拟列表重算 scrollTop 并再次触发重渲染注入飞轮。
  - 此外，设置导航图标的 `MutationObserver` 监听范围过广且在修改属性时自身被反复触发，且操作账号按钮的全局 busy 状态导致 40+ 个元素属性全量刷新并引发重排重绘。
  - 修复方案：在变更 DOM 前对容器写入 `data-agy-decisions-scanned` 并严格预检容器已有工具条；导航 Observer 限制仅监听对应属性变更（`attributeFilter`）并剥离 `characterData`；按钮 loading 状态与额度进度条 shimmer 动画改为账号级别作用域隔离。
- **修复：配额请求中上报 agy CLI 原生 User-Agent 以获取 Argon 额度分组（合并 PR #54，修复 #53）。**
  - Google Cloud Code 后端要求在 `retrieveUserQuotaSummary` 请求中携带真实的 `agy` CLI User-Agent（格式如 `Antigravity/<version> (darwin; arm64)`）才会返回 `Gemini 4 Argon` 独立额度桶。缺少该头时后端仅下发普通 Gemini 与 3P 组。
  - 配额探测服务现在自动探测本地 `agy` 版本并携带该头发送请求；当账号升级或移出专用桶时，旧版冷却记录与失效缓存自动淘汰。
- **修复：macOS 下复制活跃 SQLite WAL 时触发 libuv `copyFile` 忙循环导致 DSH Host 持续 100% CPU（修复 #52）。**
  - 原因分析：`loadAgyDbData()` 此前在读取工具参数和思考内容时，顺序将 `conversation.db`、`-wal` 和 `-shm` 复制到临时目录。在 macOS（以及其他基于 BSD 的 libuv 平台）上，当活跃 WAL 文件在复制过程中被 SQLite checkpoint 截短为 0 字节时，libuv 的 `uv_fs_copyfile` 工作线程会陷入无限忙循环，导致 DSH Host 进程持续耗尽单核 100% CPU。
  - 修复方案：完全移除临时目录与文件复制逻辑，改为直接通过 SQLite 引擎一致性读取（优先使用 `node:sqlite` 的 `DatabaseSync` 只读模式并开启 `PRAGMA query_only = ON;` 与 `busy_timeout`，后备使用 `sqlite3` CLI）。SQLite WAL 模式天然支持多读一写并发 MVCC 快照，既消除了文件截短忙循环与临时文件 I/O 争用，又保证了读取一致性。
  - 补充回归测试：覆盖活跃 WAL 读取、WAL 截短/检查点处理、sqlite3 CLI 后备路径及 0 字节文件防御。
- **修复：网络抖动时重试不再 4 秒内放弃，共用出口的号池不再被无意义轮换。**
  - 实测案例（2026-10-21 16:34–16:48）：本机代理对 `CONNECT` 返回 200 后直接掐断 TLS 长达约 14 分钟。每个账号上每次 `agy` 运行都在启动探测阶段死于 `Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF`，被 agy 包成 `Eligibility check failed: …`。DSH 约 4 秒内重试两次即宣告失败，而 Antigravity 桌面端自己的 language server 只是一直重试，网络恢复后照常工作。
  - 传输类（`NETWORK`）失败现在通过 `providerRetryAfterMs` 自带退避：同一会话连续失败按 **5s → 15s → 30s** 递增；成功或出现非传输类失败即归零，静默超过 10 分钟后重新从 5s 起算。`providerRetryPolicy` 提升为 3 次重试、`maxDelayMs: 45s`（重试插件对**超过上限**的请求延迟会直接放弃该次重试，因此上限必须高于最长退避）。
  - 只有当各账号走**不同代理**时，传输失败才算账号级问题。共用同一出口时（所有账号都走配置/系统代理，含新建号池账号被写入系统代理副本的情况）重试留在当前账号：不推进粘性指针、保留会话绑定、也不消耗本该留给配额/资格跳转的轮换预算；已结算记录的步内失败切换同样不再计数、不再换号。
  - 非传输类重试仍从 2s/4s 起步；AUTH / NETWORK / ELIGIBILITY 的判定逻辑未做任何改动。

## 0.4.67 (2026-10-20)

### English

- **Fix: Host authorization-review calls lost their output protocol (Fixes #50).**
  - When DSH's `@deepseek-ai/dsh-experimental-auto-review` plugin reviews a tool call it sends the entire rubric in `options.system` (`REVIEW_POLICY`, which demands "Return exactly one JSON object and no other text"). The adapter only forwarded `options.system` when `forwardSystemPrompt` was on — and that flag defaults to `false` — so the model received the data sections alone.
  - The model then answered the way a coding agent does ("Based on a…", preceded by a plan and a self-written test script), and the caller's `JSON.parse` threw `Unexpected token 'B', "Based on a"... is not valid JSON`. Every reviewed tool call was denied with "its body was not executed" instead of being reviewed.
  - The adapter already detects these calls (`isReview`, used to exempt reviews from the auxiliary-call gate). System-prompt forwarding now also fires on that probe, so the policy always reaches the model regardless of the global opt-in. Ordinary turns are untouched: `forwardSystemPrompt` remains `false` by default and non-review calls still drop the system prompt.
  - New tests pin both directions: a review call forwards the policy without the opt-in, and an ordinary turn still sends a bare prompt.

### 中文

- **修复：宿主授权复核调用丢失了输出协议（修复 #50）。**
  - DSH 的 `@deepseek-ai/dsh-experimental-auto-review` 插件复核工具调用时，把整份规则放在 `options.system` 里（`REVIEW_POLICY`，要求「只返回一个 JSON 对象，不得有其他文本」）。该适配器仅在 `forwardSystemPrompt` 开启时才转发 `options.system`，而此配置默认 `false`，于是模型只拿到了数据段。
  - 模型随后按编码代理的方式作答（「Based on a…」开头，前面还有计划和自写的测试脚本），调用方的 `JSON.parse` 抛出 `Unexpected token 'B', "Based on a"... is not valid JSON`。结果是每一次被复核的工具调用都以「its body was not executed」被拒绝，而不是被复核。
  - 适配器本来就能识别这类调用（`isReview`，用于把复核豁免出辅助调用闸门）。现在该判定同时触发系统提示转发，策略无论全局开关如何都会送到模型。普通轮次不受影响：`forwardSystemPrompt` 默认仍为 `false`，非复核调用照旧丢弃系统提示。
  - 新增测试固定两个方向：复核调用在未开启开关时也转发策略；普通轮次仍只发送裸提示。

## 0.4.66 (2026-10-19)

### English

- **Fix: Residual Windows console flash from agy's own auto-updater (Fixes #49).**
  - Root cause confirmed on agy 1.4.2: `--bg-updater` is spawned *inside* agy, and its `agy --version` grandchild allocates a fresh visible console. The parent's `windowsHide` and `AGY_CLI_DISABLE_AUTO_UPDATE=1` therefore apply too late — the window is already on screen (this invalidates the #23 assumption).
  - New `src/host/auto-updater.ts` pre-empts the check instead of the child: agy's 15-minute fast path (`auto_updater.go:281 Last check was less than 15 minutes ago, skipping update (fast path)`) only stats `<agy home>/last_check.timestamp`, so the plugin refreshes that mtime immediately before every spawn. The `--bg-updater` chain is then never created.
  - Covers every spawn path: turns, boot `--version`/`models` probes, model-picker `listModels` refresh, login probes and auxiliary oneshot calls. Verified end-to-end against agy 1.4.2: the run logs `skipping update (fast path)` and spawns no child.
  - Isolated accounts are respected — the timestamp is resolved through the same `ANTIGRAVITY_APP_DATA_DIR` / `GEMINI_CLI_HOME` / `HOME` / `USERPROFILE` chain the plugin spawns with, so pooled homes are never mixed and the real profile is only touched for the system account.
  - New config `suppressAgyAutoUpdate` (env `DSH_AGY_SUPPRESS_AUTOUPDATE`), default `true` on Windows and `false` elsewhere; `false` restores agy's own auto-update behaviour. Pre-emption is best-effort and never fails a run.
  - `/agy doctor` now reports the auto-updater suppression state, and the FAQ documents both this fix and the read-only `update.lock` workaround for older versions.

### 中文

- **修复：agy 自身自动更新链导致的 Windows 残留闪窗（修复 #49）。**
  - 在 agy 1.4.2 上实锤根因：`--bg-updater` 是 **agy 内部** spawn 的，它再拉起的 `agy --version` 孙进程会自行分配可见控制台，因此父进程的 `windowsHide` 与 `AGY_CLI_DISABLE_AUTO_UPDATE=1` 都来不及生效（#23 的假设在此版本不成立）。
  - 新增 `src/host/auto-updater.ts`，改从「阻止检查」下手：agy 的 15 分钟 fast path（`auto_updater.go:281 Last check was less than 15 minutes ago, skipping update (fast path)`）只 stat `<agy home>/last_check.timestamp`，插件在每次 spawn 前刷新该文件 mtime，`--bg-updater` 链便完全不产生。
  - 覆盖全部 spawn 路径：对话轮次、启动 `--version` / `models` 探测、模型选择器的 `listModels` 刷新、登录探测与 oneshot 辅助调用。已用真实 agy 1.4.2 端到端验证：日志为 `skipping update (fast path)`，无任何子进程。
  - 隔离账号同样生效——时间戳按插件 spawn 时使用的 `ANTIGRAVITY_APP_DATA_DIR` / `GEMINI_CLI_HOME` / `HOME` / `USERPROFILE` 链路解析，号池目录互不串扰，只有系统主账号才会碰到真实 profile。
  - 新增配置 `suppressAgyAutoUpdate`（环境变量 `DSH_AGY_SUPPRESS_AUTOUPDATE`），Windows 默认 `true`、其他平台默认 `false`；设为 `false` 即恢复 agy 原本的自动更新行为。拦截为 best-effort，失败绝不影响对话。
  - `/agy doctor` 增加自动更新拦截状态行；FAQ 同时补充本修复说明与旧版本可用的只读 `update.lock` workaround。

## 0.4.65 (2026-10-19)

### English

- **Fix: Paid Pro Argon Quota Pool Recognition & Metric Display (Fixes #46).**
  - Added support for top-level `summary.buckets` parsing and model-level quota metrics via `/v1internal:retrieveUserQuota`.
  - Automatically backfills `weeklyFraction` and `weeklyResetTime` when Argon models are detected in model catalog, resolving empty quota pills and dashes in `/agy pool`.
  - Updated `/agy pool` display formatting to seamlessly fallback to `remainingFraction` when `weeklyFraction` is unset.
- **Fix: Eliminate 15-Minute Flashing Black Terminal Window on Windows (Fixes #47).**
  - Removed redundant `catalog.refreshIfNeeded()` background spawn from the 15-minute periodic watchdog timer, ensuring background heartbeats strictly execute HTTPS network queries without launching `agy` CLI sub-processes.
  - Models now refresh cleanly on startup and on-demand upon model picker access.
  - Fixed `ModelCatalog` cache TTL initialization to accurately honor `getConfig().modelsCacheTtlMs`.
- **Fix: Quota Parity with `agy` CLI, Stale 5h Bucket Detection & Session Cleanup (Fixes #48).**
  - Integrated official `/v1internal:retrieveUserQuota` model-level quota metrics into `refreshAccountQuota`, matching the exact figures reported by the `agy` CLI.
  - Added `isStale5hBucket` heuristic to detect unmetered production endpoint placeholders (`remainingFraction === 1.0` with `resetTime ≈ now + 5h`) and overwrite them with active window model-level quota data.
  - Fixed endpoint fallback behavior in `fetchQuotaSummary` so `preferredEndpointIndex` is not locked to the production endpoint when endpoint 0 (`daily-cloudcode-pa.googleapis.com`) responds normally with partial groups.
  - Added unrounded quota percentage preview in frontend pill tooltips (`title="... (raw: 0.9711094)"`) for precise verification against raw API responses.
  - Added automatic cleanup of stale account bindings in `sessions.json` upon engine startup and session selection.

### 中文

- **修复：付费 Pro 账号 Argon 额度池识别与展示（修复 #46）。**
  - 增强额度解析，支持后端顶层 `summary.buckets` 以及通过 `/v1internal:retrieveUserQuota` 获取模型级别额度数据。
  - 模型探测阶段发现 Argon 模型时自动补充 `weeklyFraction` 与 `weeklyResetTime`，彻底解决客户端胶囊与 `/agy pool` 中显示空白破折号（`—`）的问题。
  - `/agy pool` 命令兼容展示 `weeklyFraction ?? remainingFraction`。
- **修复：彻底解决 Windows 环境下每 15 分钟闪烁黑终端窗口问题（修复 #47）。**
  - 从 15 分钟周期的后台刷新任务中移除了 `catalog.refreshIfNeeded()` 调用，使后台心跳严格保持在无外部进程的纯 HTTPS 网络请求，杜绝 Windows 终端弹窗。
  - 模型目录在启动和模型选择器打开时按需刷新，并修复了 `ModelCatalog` 构造时硬编码 TTL 的问题（接入 `getConfig().modelsCacheTtlMs`）。
- **修复：面板额度与 agy CLI 保持严格一致、识别 5h 虚假占位符并清理残留失效账号（修复 #48）。**
  - 对接官方 agy CLI 相同的 `/v1internal:retrieveUserQuota` 接口，将模型级实际 WTUS 额度纳入账户额度刷新体系。
  - 实现 `isStale5hBucket` 智能检测机制，识别生产域未记账的 5 小时虚假占位符（`remainingFraction === 1.0` 且 `resetTime ≈ now + 5h`），并由真实生效窗口数据覆盖替换。
  - 修复 `fetchQuotaSummary` 端点降级逻辑，在 daily 域仅返回部分组别时进行多组结果合并，不再将全局端点锁死到不记账的生产域。
  - 客户端胶囊悬浮气泡增加原始未舍入比例（例如 `97.1% (raw: 0.9711094)`）与 ISO 重置时间，方便与 agy 命令行及 API 返回对比。
  - 启动及选择账号时自动清理 `sessions.json` 中已不存在的失效废弃账号引用。

## 0.4.64 (2026-10-18)

### English

- **Feat: DSH Standard Error Code Alignment & Context Window Overflow Auto-Compaction.**
  - Added `Err.CONTEXT_WINDOW_EXCEEDED` (`CONTEXT_WINDOW_EXCEEDED`), `Err.QUOTA`, and `Err.INVALID_CREDENTIAL` aligned with `@deepseek-ai/dsh-llm` standard contracts.
  - Implemented `looksLikeContextWindowExceeded` classifier detecting Gemini/Antigravity token limit overflow signatures (`prompt is too long: \d+ tokens > \d+ maximum`, `context window exceeded`, `token limit exceeded`, etc.).
  - Mapped context overflow to `CONTEXT_WINDOW_EXCEEDED`, allowing DSH's native agent loop to trigger context auto-compaction and summarization automatically rather than failing the turn with a fatal `PROCESS_EXIT`.
- **Perf & Concurrency: Windows High-Concurrency & Zero-Blocking Credential Slots.**
  - Added in-memory cached reads for Windows Credential Manager (`readWindowsCredentialRaw`, `invalidateWindowsCredentialCache`), slashing read latency from ~516ms (synchronous PowerShell process invocation) to <0.01ms (50,000x faster).
  - Refactored `acquireCredentialSlot` cross-process locking to release `.credential-slot.lock` immediately after writing the slot identity, eliminating thread/process blocking across concurrent sessions during long LLM runs.
  - Replaced slot join polling with an event-driven `slotEvents: EventEmitter`, providing 0ms instant wakeup for concurrent turns sharing the active identity.
- **Feat: Multi-Turn Tool Call Disambiguation & Collision Self-Healing.**
  - Implemented `ToolCallState`, `rememberToolCallId`, `consumeToolBinding`, and `expirePendingToolCalls` in `src/host/mapper.ts`.
  - Disambiguates duplicate call IDs across tools (`${id}#${name}`) with FIFO ordering and assistant-turn expiration, eliminating `INVALID_ARGS` crashes in long agentic conversations.
  - Updated `parseMirrorCallId` in `src/host/recording.ts` to seamlessly parse both canonical and hash-suffixed call IDs.
- **Hardening: Headless Browser & Process Isolation Hardening.**
  - Injected `AGY_CLI_NONINTERACTIVE_HEADLESS: '1'`, `BROWSER: 'none'`, and `CI: '1'` into `withAgyQuietEnv` to strictly prevent accidental browser popups during background checks.
  - Redirected `ANTIGRAVITY_GEMINI_DIR` and `ANTIGRAVITY_APP_DATA_DIR` into isolated account directories in `isolatedHomeEnv` to eliminate credential bleed.
- **Clean: Removed redundant native `generate_image` tool.**
  - Fully removed `generate_image` registration, config schema, and related test fixtures.

### 中文

- **特性：对齐 DSH 标准错误码规范与上下文超限自动压缩触发。**
  - 新增 `Err.CONTEXT_WINDOW_EXCEEDED` (`CONTEXT_WINDOW_EXCEEDED`)、`Err.QUOTA` 与 `Err.INVALID_CREDENTIAL`，深度对齐 `@deepseek-ai/dsh-llm` 标准协议契约。
  - 实现 `looksLikeContextWindowExceeded` 分类器，精准识别 Gemini/Antigravity 上下文溢出特征（`prompt is too long: \d+ tokens > \d+ maximum`、`context window exceeded`、`token limit exceeded` 等）。
  - 上下文溢出时抛出标准 `CONTEXT_WINDOW_EXCEEDED` 错误码，使 DSH 原生 Agent 循环自动触发上下文压缩（Context Compaction / Summarization），彻底告别直接进程崩溃断连（`PROCESS_EXIT`）。
- **性能与并发：Windows 极致高并发与凭据槽位零阻塞优化。**
  - 为 Windows Credential Manager 实现高频读内存缓存（`readWindowsCredentialRaw` / `invalidateWindowsCredentialCache`），将每次查询耗时从 516ms（同步拉起 powershell.exe）降至 <0.01ms（提速超 50,000 倍），彻底杜绝事件循环被卡死。
  - 重构 `acquireCredentialSlot` 跨进程锁机制，在凭据写入槽位完成后立即释放 `.credential-slot.lock`，不再跨越整个 LLM 流式输出生命周期持锁，彻底解决多会话并发竞争卡死。
  - 将轮询等待重构为基于事件的 `slotEvents: EventEmitter` 唤醒机制，同身份并发会话实现 0ms 零延迟极速放行。
- **特性：多轮工具调用标识去重与碰撞自愈机制。**
  - 在 `src/host/mapper.ts` 中实现 `ToolCallState`、`rememberToolCallId`、`consumeToolBinding` 与 `expirePendingToolCalls` 状态机。
  - 对跨工具复用的相同 `callId` 自动添加后缀（`${id}#${name}`）并按 FIFO 队列匹配，在新 Assistant 消息到达时自动过期队列，杜绝 DSH `INVALID_ARGS` 报错。
  - 同步更新 `parseMirrorCallId`，完美支持带 `#` 后缀的工具调用解析与回溯。
- **加固：无头环境与进程隔离全面加固（防弹窗机制）。**
  - 在 `withAgyQuietEnv` 中注入 `AGY_CLI_NONINTERACTIVE_HEADLESS: '1'`、`BROWSER: 'none'` 与 `CI: '1'`，从底层彻底阻止任何意外触发的浏览器登录弹窗。
  - 在 `isolatedHomeEnv` 中重定向 `ANTIGRAVITY_GEMINI_DIR` 与 `ANTIGRAVITY_APP_DATA_DIR` 至账号隔离目录，杜绝环境变量遗漏导致的全局配置污染与凭据泄露。
- **精简：移除冗余原生图像生成工具（`generate_image`）。**
  - 彻底下线 `generate_image` 工具定义、配置项声明及对应测试文件。

## 0.4.63 (2026-10-18)

### English

- **Fix: Prevent Mermaid post-render cleanup from deleting active diagram SVGs.**
  - Resolved an issue where rendered flowchart SVGs were immediately removed by `cleanupTempElements` in the `finally` block due to an indiscriminate `document.getElementById(id)` query matching the newly inserted diagram SVG.
  - Added ancestor check (`closest('[data-agy-mermaid-svg]')`) to ensure only leaked standalone temporary DOM elements outside the diagram container are purged.
- **Fix: Enhanced Argon quota pool detection (Issue #46) and model effort support.**
  - Added bucket-level Argon detection in quota summary parsing (`hasArgonBucket`), resolving cases where Paid Pro accounts had their Argon quota pools omitted due to varied group naming.
  - Enabled reasoning effort folding and `--effort` parameter support for `argon`-prefixed models, and added `gemini-4-argon` to `DEFAULT_FALLBACK_MODELS`.
- **Docs: Correct feature descriptions & refresh visual documentation.**
  - Corrected inaccurate and exaggerated phrasing in the README feature table regarding settings consolidation, secondary parallel leases, and native context caching.
  - Replaced dashboard screenshot with pixel-perfect mosaic redactions on all user email addresses, and enriched the documentation with real-world Token usage and 1M context metering figures.

### 中文

- **修复：Mermaid 流程图渲染后被清理机制误删导致内容空白消失的问题。**
  - 修复 `cleanupTempElements` 在清理泄漏的临时 DOM 元素时，因直接通过 `document.getElementById(id)` 查找而误删了刚刚挂载到页面容器中的正式 `<svg>` 节点，导致流程图渲染后瞬间空白的问题。
  - 增加最近祖先判断（`closest('[data-agy-mermaid-svg]')`），确保仅清理逃逸至容器外部的游离临时节点，正式图表永久保留。
- **修复：付费 Pro 账号 Argon 额度池识别增强（Issue #46）与模型调用支持。**
  - 在配额解析中增加 bucket 层级的 Argon 标识检测（`hasArgonBucket`），彻底解决因分组名称变体导致的付费 Pro 账号未识别 Argon 额度池的问题。
  - 支持 `argon` 模型前缀的思维强度折叠与 `--effort` 参数传递，并在 `DEFAULT_FALLBACK_MODELS` 中补齐 `gemini-4-argon`。
- **文档：纠正功能说明表述并升级图文文档（邮箱全面脱敏）。**
  - 纠正 README 特性表中关于“插件页详情零冗余复用”、“同账号二次并发租赁”与“97% 缓存命中”的不准确表述，还原本质功能（设置控制台内嵌、副账号同身份并发租约、原生上下文缓存真实计量）。
  - 全新更新控制台仪表盘截图，对所有账号邮箱实施严格的像素级马赛克脱敏，并新增真实会话 Token 用量与 1M 上下文负载的图文展示。

## 0.4.62 (2026-10-17)

### English

- **Feat: Capacity vs. Account exhaustion separation & stay-on-capacity backoff.**
  - **Decoupled Capacity vs. Account**: Added `looksLikeCapacityExhaustion` to distinguish upstream datacenter/cluster overload (503/529, "high demand", "capacity exceeded", "resource temporarily exhausted") from per-account rate limits (429 per-token/per-request exhaustion).
  - **Stay Strategy**: Capacity overloads now surface as retryable `Err.OVERLOADED` (preserving `rate limit (server capacity overloaded)` for downstream compatibility). `rotateAway` skips account rotation when capacity is overloaded, avoiding rapid, fruitless churn through the entire account pool during regional Google outages.
- **Feat: Windows cross-process slot lock with `process.kill(pid, 0)` liveness detection & instant self-healing.**
  - **Liveness Detection**: Implemented `isProcessAlive(pid)` leveraging `process.kill(pid, 0)` with proper platform-level `ESRCH` and `EPERM` error code handling.
  - **Instant Stale Lock Reclamation**: In `acquireCrossProcessSlotLock` for Windows multi-process slot arbitration, stale locks from abruptly killed or crashed processes are detected immediately upon PID verification and cleanly removed, eliminating unneeded blocking waits.
- **Feat: Zero-flicker optimistic account switching & shimmer loading animation.**
  - **Optimistic Account Switch**: Switching accounts in `AgySettingsSection` triggers an immediate 0ms UI update (`optimisticActiveId`) with graceful rollback on error, eliminating UI redraw jitter and perception latency.
  - **Quota Shimmer Effect**: Integrated CSS shimmer animation (`@keyframes agy-shimmer` & `.agy-shimmer-track`) into quota progress bars during refresh and pending states, delivering a polished, modern look.
- **Fix: Unified proxy indicator badge & system proxy inheritance for primary account.**
  - **Inherited Proxy Visibility**: The proxy tag (`[globe] Proxy`) now resolves effective proxy configuration (`acc.proxyUrl || pool.systemProxy`). When accounts rely on global/system proxy settings, the proxy badge is reliably shown on the primary account alongside other accounts instead of silently omitting it.
  - **Proxy Tooltip & Placeholder**: Hovering on the proxy tag now shows the effective proxy URL (`title: effectiveProxy`), and modal/input placeholders dynamically reflect the inherited system/global proxy URL.

### 中文

- **新功能：容量过载与账号配额耗尽精准解耦，机房压力下实行原地退避（Stay）。**
  - **过载类型分离**：引入 `looksLikeCapacityExhaustion`，精准区分 Google 机房级/区域级容量瓶颈（503/529、"high demand"、"capacity exceeded"、"resource temporarily exhausted"）与单个账号的 429 频率超限。
  - **原地退避调度（Stay）**：容量压力统一抛出可重试的 `Err.OVERLOADED`（错误信息保留 `rate limit (server capacity overloaded)` 以向下兼容）。`rotateAway` 遇到容量过载时跳过轮换、留在当前账号，彻底杜绝在机房整体拥堵时盲目将全号池快速轮换耗尽的恶性循环。
- **新功能：Windows 跨进程凭证锁与 `process.kill(pid, 0)` 进程存活探测秒级自愈。**
  - **进程存活性探测**：实现高可靠的 `isProcessAlive(pid)`，基于 `process.kill(pid, 0)` 准确识别 `ESRCH`（进程不存在）与 `EPERM`（跨权限存活进程）。
  - **崩溃孤儿锁秒级清理**：在 Windows 多进程凭证槽互斥锁（`acquireCrossProcessSlotLock`）中，当持锁 PID 意外崩溃或被强杀时，竞争进程通过存活探测瞬间判定孤儿锁并自愈重置，无需冗长的超时等待。
- **新功能：前端账号切换 0ms 乐观响应防闪烁与配额微光（Shimmer）动效。**
  - **0ms 乐观切换**：在 `AgySettingsSection` 控制台切换账号时立即通过 `optimisticActiveId` 刷新界面状态并带有错误自动回滚保护，彻底消除切换等待过程中的白屏闪烁与延迟感。
  - **配额微光流光动效**：配额条（`renderFamilyQuotaBar`）在刷新或等待就绪时接入平滑流光动效（`@keyframes agy-shimmer` 与 `.agy-shimmer-track`），交互反馈更具质感。
- **修复：统一代理标识展示与主账号系统/全局代理继承识别。**
  - **继承代理完整透出**：代理徽标（`[globe] 代理`）统一解析账号生效代理（`acc.proxyUrl || pool.systemProxy`）。当主账号继承使用系统/全局代理设置时，与号池副账号一样稳定展示代理徽标，消除“主账号缺少代理标识”的疑惑。
  - **代理悬浮提示与输入框占位符**：鼠标悬停在“代理”徽标上可直接查看完整生效代理 URL；代理编辑框与新建账号对话框动态展示当前继承的系统代理地址。

## 0.4.61 (2026-10-17)

### English

- **Feat: Official vector logo redesign & zero-redundancy console reuse across DSH.**
  - **Redesigned Vector Logo** (`assets/icon.svg` & `./icon.svg` + `package.json` `icon`): Clean, transparent-background 36x36 retina vector icon featuring a vibrant antigravity orb gradient (`#38BDF8` → `#6366F1` → `#9333EA` → `#C026D3`), front/back occluded orbital rings, specular crescent highlight, and dual satellite bridge nodes (cyan & magenta). Pinned by `test/client-plugin-meta.test.ts`.
  - **Settings & Navigation Brand Icons**:
    - Upgraded `agyIcon` in Settings section header and Modal Console dialog to render the full official vector logo geometry.
    - Added `installSettingsNavIcon` dynamically targeting the Settings dialog navigation sidebar (`[role="dialog"] nav button`), replacing DSH's fallback gear icon with the official Antigravity logo.
  - **Zero-Redundancy Plugin Page Console**: Directly reuses the identical `AgySettingsSection` console in the plugins bundle/row view (`plugins.bundle.config` & `plugins.row.config`), eliminating duplicate dashboard code while keeping list card summaries clean.
  - **Display Metadata**: Localized title and description in `locale/{en,zh,es,pt-BR}.json` ("Antigravity 桥接").

### 中文

- **新功能：官方矢量 Logo 视觉重构与 DSH 全场景控制台零冗余复用。**
  - **矢量 Logo 全新设计**（`assets/icon.svg` 与 `./icon.svg` + `package.json` `icon` 字段）：采用纯透明背景、36x36 视网膜矢量微标，包含反重力渐变球体（`#38BDF8` → `#6366F1` → `#9333EA` → `#C026D3`）、前后立体穿插引力环、月牙镜面液态高光与双子引力光节点（天青与洋红）；通过 `test/client-plugin-meta.test.ts` 强校验。
  - **设置界面与左侧导航图标全面接入 Logo**：
    - 设置面板顶部与控制台弹窗标题的 `agyIcon` 升级为官方矢量微标几何体。
    - 新增 `installSettingsNavIcon`，动态匹配设置对话框左侧导航菜单（`[role="dialog"] nav button`），将系统默认齿轮图标替换为专属 Antigravity Logo。
  - **插件详情页零冗余复用**：侧边栏插件页（`plugins.bundle.config` 与 `plugins.row.config`）在详情页面中直接复用原版 `AgySettingsSection` 控制台，列表摘要卡片保持纯粹轻量，彻底避免界面冗余与代码重复。
  - **展示元数据**：`locale/{en,zh,es,pt-BR}.json` 注入本地化展示元数据（"Antigravity 桥接"）。

## 0.4.60 (2026-10-17)

### English

- **Fix: same-grant runs on a SECONDARY pool account now run in parallel — only identity SWITCHES serialize (cardboard-empire starvation, 2026-10-17).**
  - **Incident**: the active pool account was a secondary (`elegantmanco@…`); only the primary account had a fast path, so every secondary run held the machine-global Windows credential slot EXCLUSIVELY for its whole run. One long agy run (the quota-investigation session, 12:34:30–12:44:18, 79 mirrored steps) starved all other sessions: three cardboard-empire turns sat at `request/context` for 8m50s+ with zero tokens even though their `request/header` had already been logged. When the long run exited the queue drained 16s later (first token 12:44:34) — the slot, not agy, was the bottleneck.
  - **Change** (`credential-slot.ts`): the installed SECONDARY identity is now reference-counted. The first run performs the exclusive handoff and keeps the mutex; later runs on the SAME grant join as fast leases after proving the slot still carries that grant (`sameCredentialGrant` on every join, so an external slot takeover is never joined). **Runs already queued for the slot also join**: while waiting they poll every 100ms and take a lease the moment their own grant is installed, so a backlog of turns drains in parallel instead of one whole run at a time (the exact incident shape). The LAST holder persists a rotated access token and restores the primary. `fastPathRunCount()` now reports primary fast runs + live same-identity secondary holders, and `/agy status` shows the combined number.
  - **Anti-starvation invariant preserved**: a run that needs a DIFFERENT identity (or the primary) registers a switch claim BEFORE queueing on the mutex; new same-identity joins are refused while any claim is outstanding (the single `slotSwitchPending` boolean became a `pendingSwitchClaims` counter), so a switcher can no longer be postponed indefinitely. Same-grant refreshes remain safe: refresh tokens are not single-use, and every joiner verifies the grant before running.
  - **Tests** (`credential-slot.test.ts`): same-identity secondary runs share one installed identity and run in parallel (the mutex stays held by the owner until the last peer exits); an identity switch waits for EVERY peer; a pending switch refuses new peers (no starvation); a peer does not join an installed identity the slot no longer carries; last-holder rotated-token write-back; `parallel: false` still restores full exclusivity; existing corruption guards unchanged (26/26 pass).
- **Fix: live Gemini quota synchronization & accurate 5h / weekly limit display.**
  - **Root Cause**:
    1. `AGY_ENDPOINTS` placed `https://cloudcode-pa.googleapis.com` ahead of `https://daily-cloudcode-pa.googleapis.com`. `cloudcode-pa` is the Cloud Code for VS Code legacy PA endpoint, returning a separate quota pool (which showed 4% @ 15:07).
    2. `src/host/quota.ts` hardcoded `agyUserAgent` default to `1.1.15`. Google's Antigravity backend (`daily-cloudcode-pa.googleapis.com`) checks client versions and omits the entire `Gemini Models` group when receiving `1.1.15`, returning only third-party models. With `2.24.0` (matching Antigravity IDE 2.24.0), it immediately returns both Gemini Models and Claude/GPT groups with live 5-hour and weekly buckets.
    3. Reordered `AGY_ENDPOINTS` to prioritize Antigravity's native `https://daily-cloudcode-pa.googleapis.com` endpoint, and updated `agyUserAgent` default version to `2.24.0`.
  - **Result**: "刷新额度" and "同步" immediately display accurate Gemini 5-hour and weekly limits matching Antigravity IDE (e.g. 99% / 99% with correct reset countdowns) instead of getting stuck at 4%.
- **Fix: primary account on Windows self-heals from durable verified store and prevents sibling account log pollution.**
  - **Issue**: On Windows, the primary account (`systemHome`) could display a secondary account's email (e.g. `elegantmanco@…` instead of `g98…`) after background quota polls. The background quota poller read `detectEmailFromAgyLogs` from `~/.gemini/antigravity-cli/log`, where secondary accounts executing in the shared CLI home wrote auth success log lines.
  - **Fix**: The primary account on Windows now binds directly to the durable verified store (`.primary-credential.json`, written only from live Google token verification). `normalizeLegacyPrimary` self-heals on startup/reload, and `detectEmailFromAgyLogs` rejects any email belonging to sibling accounts in the pool.

### 中文

- **修复：同一授权下的次级账号运行现在可以真正并行——只有「身份切换」才串行（cardboard-empire 饿死事件，2026-10-17）。**
  - **事件**：当时生效的是号池里的次级账号（`elegantmanco@…`），而快路径只给系统主账号，于是每个次级运行都要独占机器级 Windows 凭据槽直到整个 run 结束。一个长 agy 运行（额度排查会话，12:34:30–12:44:18，79 个镜像步骤）把其它会话全部饿死：三个 cardboard-empire 回合停在 `request/context` 8 分 50 秒以上、零 token，而它们的 `request/header` 早已记录。长运行退出后 16 秒内队列就动了起来（12:44:34 首个 token）——证明瓶颈是凭据槽而不是 agy。
  - **改动**（`credential-slot.ts`）：次级账号装入槽位的身份改为**引用计数**。第一个 run 完成独占交接并持有互斥锁；之后**同一授权**的 run 通过 `sameCredentialGrant` 校验槽位仍携带该凭据后直接加入（外部改写槽位时不会误加入）。**已经排队等槽的 run 也会加入**：排队期间每 100ms 轮询一次，一旦自己的授权被装入就立刻转成并行租约——这样一整批积压回合会并行排空，而不是一个 run 接一个 run 地串（正是本次事件形态）。**最后一个 holder** 才回写轮换后的 access token 并还原主账号。`fastPathRunCount()` = 主账号快路径 + 次级同身份在跑数，`/agy status` 展示合并值。
  - **防饿死不变量保留**：需要切换身份（或切回主账号）的运行会在排队**之前**登记切换声明；只要有声明未完成，新的同身份 run 一律拒绝加入（原来的单个 `slotSwitchPending` 布尔改为 `pendingSwitchClaims` 计数），切换者不会再被无限推迟。同授权并发刷新是安全的（refresh token 非一次性），且每个加入者都会先校验授权。
  - **测试**：同身份次级并行（互斥锁由所有者持有直到最后一个 peer 退出）、身份切换等待全部 peer、切换待定时拒绝新 peer（防饿死）、槽位被外部改写时不加入、最后持有者回写轮换 token、`parallel: false` 仍完全串行、原有防损坏守卫不变（26/26 通过）。
- **修复：Gemini 额度显示 4% 卡死及刷新/同步无效问题，还原真实的 5 小时与周额度。**
  - **根本原因**：
    1. `AGY_ENDPOINTS` 此前误将 `https://cloudcode-pa.googleapis.com`（Cloud Code PA 遗留端点）置于首位，导致请求命中了非 Antigravity 的老配额周期（显示为 4.06% ↺ 15:07）。
    2. `src/host/quota.ts` 中的 `agyUserAgent` 默认写死了版本号 `1.1.15`。Google Antigravity 后端（`daily-cloudcode-pa.googleapis.com`）对客户端版本有特性拦截：当 UA 为 1.x 时，响应中直接剔除 `Gemini Models` 额度组，导致此前测试误以为该端点缺失 Gemini 数据。更新为 `2.24.0`（与 Antigravity IDE 2.24.0 官方客户端一致）后，后端即刻完整返回 Gemini Models 的 5 小时与周额度。
    3. 将 `AGY_ENDPOINTS` 调整为优先请求 Antigravity 原生端点 `https://daily-cloudcode-pa.googleapis.com`，并将 `agyUserAgent` 默认版本升级为 `2.24.0`。
  - **效果**：点击「刷新」或「同步」后，插件面板即刻正确呈现与 Antigravity IDE 一致的真实额度（如 99% 5 小时额度与 99% 周额度及各自正确的重置倒计时），不再卡死在 4%。
- **修复：Windows 主账号身份自愈并防御副账号日志污染（主账号显示为副账号邮箱问题）。**
  - **问题**：在 Windows 单槽位多账号环境下，后台每 15 分钟的额度轮询通过 `detectEmailFromAgyLogs` 扫描全局 CLI 日志目录；当副账号（如 `elegantmanco@…`）在本地运行留下认证日志后，主账号邮箱被误覆盖为副账号，导致控制面板主账号显示错误。
  - **修复**：主账号在 Windows 下权威绑定持久化验证凭据（`.primary-credential.json`），启动与重新载入时通过 `normalizeLegacyPrimary` 自动自愈；日志探测增加兄弟账号守卫（Sibling Account Guard），坚决忽略已在号池中的副账号邮箱，杜绝反向污染。

## 0.4.59 (2026-10-16)

### English

- **Fix: turns queued for the Windows credential slot could pend forever as invisible zombies, immune to Stop (cardboard-empire incident, 2026-10-16 22:44).**
  - **Incident**: a turn dispatched while another session's 32-minute run held the process-global credential slot never received the release wake-up. The turn sat at `request/context` with no agy process spawned for 30+ minutes; the idle watchdog never armed (it only arms after spawn); Stop did nothing because no wait in the dispatch phase observed the abort signal; and the leaked dispatch held one of the 3 `maxConcurrent` slots, starving later turns of other sessions into the same wedge.
  - **Changes**:
    1. **`AsyncMutex` rewrite** (`credential-slot.ts`): the promise-chain FIFO could never remove a waiter — an abandoned/aborted one would wedge the whole chain behind it. Now an explicit queue: a cancelled or timed-out waiter is REMOVED and the holder's release wakes the head directly. Cancelling a waiter deliberately does NOT grant the mutex (it is still held).
    2. **Abort + bounded wait for the slot** (`acquireCredentialSlot`): new `signal` / `dispatchTimeoutMs` resolve-options. Stop now ends a queued dispatch immediately (`AbortedWaitError`); a bounded wait fails visibly (`WaitTimeoutError`) instead of parking silently.
    3. **Lost-wake-up self-heal**: while queued, a liveness poll (5s) re-checks and takes the mutex directly if it is actually free — the exact failure shape from the incident now self-corrects within seconds even if a wake-up is ever lost again.
    4. **Dispatch observability**: a 2-minute heartbeat logs the queue state ("dispatch still waiting Nm — X waiter(s), Y holder(s) … press Stop to cancel") so a stuck dispatch is visible in the console instead of a silent spinner.
    5. **Dispatch retry** (`adapter.ts`): on a hard-cap slot timeout the dispatch releases the concurrency slot, backs off abort-aware (2s→4s→…→15s), and retries (`dispatchRetries`, default 1); exhaustion fails the turn VISIBLY with guidance — never an infinite pending state. Retry is confined to the pre-spawn dispatch phase; a turn that already emitted output is never re-driven.
    6. **Rate-limit spacing sleep** is now abort-aware (Stop during the 60s window no longer spawns a turn nobody is reading).
  - **Config**: new `dispatchTimeoutMinutes` (default **15** — each attempt waits up to 15 minutes for the slot, so persistence ≈ (1+retries)×15 min before a visible failure; 0 = wait indefinitely, still abort-aware / poll-healed / heartbeat-logged) and `dispatchRetries` (default 1). User-facing entry: `/agy dispatch` (inspect live queue + effective caps), `/agy dispatch <minutes|off>` and `/agy dispatch-retries <n>` — persisted via runtime overrides, effective next turn.
  - **Fix: artificial concurrency limits removed — native agy parallelism restored.**
    - agy is a stateless CLI and handles concurrent processes natively; the only machine-global constraint on Windows is the single credential store, and only when its IDENTITY changes.
    - **Same-account fast path** (`parallelSameAccount`, default **on**): a run whose credential already sits in the slot starts immediately WITHOUT the mutex, so N sessions on one account run truly in parallel (concurrent refreshes on one grant are safe — refresh tokens are not single-use). `/agy parallel <on|off>` toggles it.
    - **Account switches still serialize** (correctness): a secondary waits for same-account runs to drain before swapping the slot, new fast paths are refused while a switch pends, and the switch restores the primary afterwards — the anti-corruption invariants are unchanged and covered by new tests.
    - **`maxConcurrent` default 3 → 0 (unlimited)**: no artificial admission bound; Google rate limits and the pool's cooldowns are the natural regulators. `/agy max-concurrent <n|off>`.
  - **Fix: quota merge — the real remaining was blocked by the 6h window gate.** When the 5h bucket is exhausted, Google reports the NEXT reset at the weekly boundary (14+ hours out); the `is5hWindow` gate (reset must land within 6h) skipped the per-model merge, so the UI kept showing the coarse summary's meaningless "100%, resets in now+5h" placeholder while the account was actually down to **4.06%** (observed live 2026-10-17 00:37: reported reset 05:37:49 == refresh+5h exactly, while every model row carried 4.06% @ 15:07). The merge now tightens to the LOWEST reported remaining regardless of which window it owns; the weekly row stays visible separately. Regression test reproduces the exact incident numbers.
  - **Fix: goal completion short-circuit swallowed genuine user messages.** `isGoalToolContinuation` scanned a fixed trailing window for goal markers "anywhere": a message sent right after a goal completed (the goal tool-result was still in that window) was finished as an EMPTY turn without spawning agy — twice in a row, "把相关的经验整理到agents.md" never reached the agent (2026-10-17, turns completed in 7s/16s with zero output). The scan now walks backwards and STOPS at a genuine user instruction (harness-injected texts — time samples, system-reminder wrappers, runtime context — stay transparent), so markers only short-circuit while they are actually the trailing content.
  - **Tests**: mutex cancel-removes-and-wakes-next; timeout keeps the queue flowing; lost-wake-up poll grant; `acquireCredentialSlot` rejects when already aborted, honors Stop while queued, and fails visibly on the bounded wait; same-account fast path / drain / starvation; quota weekly-boundary tightening; goal-continuation genuine-message cases.

### 中文 (Chinese)

- **修复：排队等 Windows 凭据槽位的回合可能永远挂起成隐形僵尸，且 Stop 无法取消（cardboard-empire 事件，2026-10-16 22:44）。**
  - **事件**：一个回合在另一会话 32 分钟长任务持有进程级凭据槽位期间派发，之后永远没有收到释放唤醒。该回合停在 `request/context`，30 多分钟没有拉起任何 agy 进程；空闲看门狗从未武装（只在 spawn 后才武装）；按 Stop 无效，因为派发阶段的所有等待都没有观察中止信号；泄漏的派发还占着 3 个 `maxConcurrent` 槽位之一，把其他会话的新回合也拖进同样的卡死。
  - **修改**：
    1. **重写 `AsyncMutex`**（credential-slot.ts）：原来的 promise 链式 FIFO 无法移除等待者——一个被放弃/中止的等待者会把整条链卡死。现在改为显式队列：被取消/超时的等待者会被移除，持有者释放时直接唤醒队头。取消等待者刻意不发放互斥锁（锁仍被持有）。
    2. **槽位等待支持中止与限时**（`acquireCredentialSlot`）：新增 `signal` / `dispatchTimeoutMs` 选项。Stop 现在立即结束排队中的派发（`AbortedWaitError`）；限时等待可见地失败（`WaitTimeoutError`），不再静默挂起。
    3. **丢失唤醒自愈**：排队期间每 5 秒自检一次，发现锁实际空闲就直接取锁——即使唤醒再次丢失，本事件形态也会在数秒内自愈。
    4. **派发可观测性**：每 2 分钟心跳记录队列状态（"dispatch still waiting Nm — X waiter(s), Y holder(s) … press Stop to cancel"），卡死的派发在控制台可见，而不是无声转圈。
    5. **派发重试**（adapter.ts）：槽位硬超时后释放并发槽位、可中止退避（2s→4s→…→15s）并重试（`dispatchRetries`，默认 1）；重试耗尽则让回合可见地失败并给出处理指引——绝不无限 pending。重试仅限 spawn 前的派发阶段；已经产出内容的回合绝不重跑。
    6. **限流退避 sleep** 支持中止（60 秒窗口内的 Stop 不再照常 spawn 一个没人读的回合）。
  - **配置**：新增 `dispatchTimeoutMinutes`（默认 **15** —— 每轮最多等 15 分钟，含重试总坚持 ≈ (1+重试)×15 分钟后可见失败；0 = 无限等待，仍可中止/轮询自愈/心跳可见）与 `dispatchRetries`（默认 1）。用户入口：`/agy dispatch`（查看实时队列与当前配置）、`/agy dispatch <分钟|off>` 与 `/agy dispatch-retries <次数>` —— 经 runtime overrides 持久化，下一回合生效。
  - **修复：移除人为并发限制，恢复 agy 原生并行能力。**
    - agy 是无状态 CLI，天然支持多进程并发；Windows 上唯一的机器级约束是单一凭据库，且仅在**账号身份切换**时才需要互斥。
    - **同账号快路径**（`parallelSameAccount`，默认**开**）：凭据已在槽位中的账号立即启动、完全不取互斥锁 —— N 个会话在同一账号上真并行（同一授权的并发 token 刷新是安全的，refresh token 非一次性）。`/agy parallel <on|off>` 开关。
    - **账号切换仍然串行**（正确性）：副账号先等同账号 run 全部退出再换槽位；切换等待期间拒绝新的快路径；切换完成后恢复主账号 —— 防腐蚀不变量原样保留，新增测试覆盖。
    - **`maxConcurrent` 默认 3 → 0（不限制）**：移除人为准入上限；Google 速率限制与账号池冷却是天然调节器。`/agy max-concurrent <n|off>`。
  - **修复：配额合并 —— 真实剩余被 6 小时窗口门槛挡掉。** 5 小时桶耗尽时，Google 把下一次重置报在周边界（14+ 小时后）；`is5hWindow` 门槛（重置必须落在 6 小时内）跳过了逐模型合并，于是界面持续显示粗粒度汇总端点那个无意义的"100%，now+5h 重置"占位值，而账号实际只剩 **4.06%**（2026-10-17 00:37 实测：上报重置 05:37:49 恰好等于刷新时刻+5h，而所有模型行都是 4.06% @ 15:07）。合并现在无条件取各来源中**最低**的剩余值；周额度行照常单独显示。回归测试复现了本次事故的精确数字。
  - **修复：目标完成短路吞掉了真实用户消息。** `isGoalToolContinuation` 在固定尾部窗口里"任意位置"找目标标记：目标完成后立刻发送的消息（目标工具结果还在窗口里）被当成完成跳直接空转结束——连续两次，"把相关的经验整理到agents.md" 根本没到达 agent（2026-10-17，7 秒/16 秒"已完成"但零输出）。扫描改为从末尾回溯，遇到**真实用户指令即停止**（宿主注入的文本——时间采样、system-reminder 包裹、运行时上下文——保持透明），目标标记只有在真正处于末尾时才短路。
  - **测试**：互斥锁取消后移除并唤醒下一个；超时不阻塞队列；丢失唤醒的轮询补偿；`acquireCredentialSlot` 已中止即拒绝、排队中响应 Stop、限时等待可见失败；同账号快路径 / 排空 / 防饿死；配额周边界收紧；目标延续真实消息场景。

## 0.4.58 (2026-10-16)

- **Fix: DSH `/goal` loop restart bug (autonomous runs continuing indefinitely instead of marking complete).**
  - **Root Cause**:
    1. In `src/host/mapper.ts`, whenever an agy run finished with `!ev.ok` (e.g. background EOF/network timeout right as generation finishes), it yielded `{ type: 'finish', reason: { kind: 'stop' } }` and returned early, bypassing the `supportsGoalUpdate` synthetic `update_goal` completion call even when agy generated a full, successful text response. DSH interpreted this as an uncompleted round and scheduled subsequent rounds indefinitely.
    2. In `src/index.ts`, `sessionGoal` attempted to read `session.events`, but DSH `Session` instances store events in `session.log` / `session.snapshotEvents()`, causing session goal resolution to always return `null`.
    3. In `src/host/dsh-goal.ts`, `isGoalToolContinuation` only inspected `messages[messages.length - 1]`. When DSH executes `update_goal`, it defers a `<goal_complete>` user notice (`source.kind: 'tool-goal'`), placing the tool result at `messages.length - 2` and causing agy to respawn on the completion notice.
  - **Fix**:
    1. `EventMapper.map` now unifies the finish path so `update_goal` and `exit_plan_mode` are always dispatched upon successful response generation regardless of trailing transport EOF flags.
    2. `sessionGoal` queries DSH's live `ctx.goals.get(agent)` in O(1) and falls back to `session.log` / `session.snapshotEvents()`.
    3. `isGoalToolContinuation` checks the trailing span for `agytc-bridge-goal-`, `source.kind === 'tool-goal'`, and `<goal_complete>`, finishing cleanly without respawning agy.
    4. Marked `tool-goal` and `<goal_complete>` as synthetic harness messages so they never get treated as human user instructions.

- **Fix: real-time 5-hour quota consumption and rolling countdown now accurately display instead of staying frozen at 100% / blank.**
  - **Root Cause**:
    1. Google's `retrieveUserQuotaSummary` endpoint returns coarse group-level numbers (`gemini-5h: 1.0`), while `fetchAvailableModels` reports the actual per-model 5-hour consumption and active rolling reset time (e.g. `0.70`, reset in 12 minutes). `QuotaService.refreshAccountQuota` gated the per-model tightening behind `else if (familyQuotas[fam]!.remainingFraction === undefined)`, so whenever the coarse summary returned `1.0`, active model usage was completely ignored and the family quota was locked at `100%`.
    2. In `fetchAvailableModels`, hitting any staging endpoint (`daily-cloudcode-pa`) set `this.preferredEndpointIndex`, causing subsequent `retrieveUserQuotaSummary` calls to target the staging endpoint (which omits Gemini entirely).
    3. `mergeFallbackFamilyQuota` returned stale `prev` data whenever `prev.remainingFraction` existed, freezing accounts at their 10:04 AM state (`resetTime` in the past), which caused `formatQuotaWindow` to drop the expired timestamp as empty and render no duration at all.
  - **Fix**:
    1. `fetchAvailableModels` now only sets `preferredEndpointIndex` if the endpoint is the official production endpoint (index 0).
    2. Active 5-hour model consumption (window <= 6h) now tightens `familyQuotas[fam].remainingFraction` and its `resetTime` even when summary returned a coarse `1.0`.
    3. Full-quota rows where `resetTime` has expired safely fall back to "已重置 · 可用" instead of a blank row, while active windows display the real rolling countdown (e.g. `↻ 02:50 (4小时 55分钟)`).

## 0.4.57 (2026-10-16)

### English

- **Fix: transient network jitter no longer sticky-quarantines healthy accounts as "需重新登录".**
  - **Background**: agy prints the same 939-byte "Authentication required" stderr banner whether the login is really dead OR its keyring auth merely missed its hard 10s window on a flaky network. One afternoon of proxy jitter (2026-10-16) quarantined three healthy accounts on first sight; `setActiveAccount` then refused the quarantined slot with 该账号当前不可用（冷却或需重新登录）.
  - **Changes**:
    1. **Log-evidence classification** (`src/host/agy-log.ts` + `looksLikeAuthVerificationJitter`): the adapter now snapshots agy's per-run `cli-*.log` set before spawning and reads this run's log on an auth-shaped failure. `keyringAuth: timed out after 10s` / `failed to fetch user info` / `userinfo request failed` prove a STORED credential existed and only the network was down — the failure is reclassified NETWORK (retryable, rotates, no quarantine). An authoritative token error (`invalid_grant`…) always wins over jitter. Verified against real logs: the genuine sign-out log contains zero occurrences of every jitter marker.
    2. **Confirmation-gated quarantine** (`pool.noteAuthFailure`): a bare, non-authoritative "not signed in" banner no longer sets the sticky `authRequired` flag on the first occurrence — it only rotates the account away for the current retry. The flag hardens into a real quarantine on a second consecutive failure with no success in between; a successful run resets the streak. Authoritative OAuth paths (`invalid_grant` from the token endpoint) and the explicit re-login paths still quarantine immediately.
  - **Tests**: classifier fixtures from the real jitter and sign-out logs; log-reader run attribution; single-strike / streak-reset pool semantics; end-to-end `auth-jitter` fake mode ⇒ NETWORK with no flag, bare `auth` banner ⇒ AUTH with no flag on first sight.

### 中文 (Chinese)

- **修复：瞬时网络抖动不再把健康账号错误地隔离为"需重新登录"。**
  - **背景**：无论登录是真的失效，还是 keyring 鉴权在抖动网络上没赶上 10 秒硬超时，agy 都会打印同一段 939 字节的 "Authentication required" stderr 横幅。2026-10-16 一个下午的代理抖动就让三个健康账号被一次性隔离；随后 `setActiveAccount` 对被隔离账号直接返回 该账号当前不可用（冷却或需重新登录）。
  - **变更**：
    1. **基于日志证据的分类**（`src/host/agy-log.ts` + `looksLikeAuthVerificationJitter`）：适配器在 spawn 前对 agy 的本次运行日志（`cli-*.log`）做快照，出现鉴权形态失败时读取本次日志。`keyringAuth: timed out after 10s` / `failed to fetch user info` / `userinfo request failed` 证明本地确实存有凭据、只是网络不通 —— 此时失败改判为 NETWORK（可重试、轮转、不隔离）。权威的 token 错误（`invalid_grant` 等）永远优先于抖动证据。已用真实日志验证：真正登出的日志中所有抖动标记出现次数为 0。
    2. **隔离需二次确认**（`pool.noteAuthFailure`）：不带权威证据的裸"未登录"横幅，第一次出现不再直接置粘性 `authRequired` 标记，仅为本次重试轮转走；只有连续两次失败且中间没有成功才升级为真正隔离；一次成功运行即清零计数。权威 OAuth 路径（token 端点返回 `invalid_grant`）与显式重新登录路径仍在首次即隔离。
  - **测试**：取自真实抖动/登出日志的分类器用例；日志读取器的"仅本次运行"归属；单次不隔离/成功清零的池语义；端到端 `auth-jitter` 假模式 ⇒ NETWORK 且无标记，裸 `auth` 横幅 ⇒ AUTH 且首次不隔离。

## 0.4.56 (2026-10-16)

### English

- **Feature: Gemini 4 Argon (Pro/Ultra) now shows as its own quota family with its separate weekly limit.**
  - **Background**: Antigravity now grants paid Google AI Pro / Ultra accounts access to **Gemini 4 Argon**, which bills against its OWN weekly quota pool (it does not consume the plain Gemini pool). The backend surfaces this as a dedicated quota group in `retrieveUserQuotaSummary` (display name like "Gemini 4 Argon") and as `gemini-4-argon-low/-medium/-high` model ids in `fetchAvailableModels`.
  - **Changes**:
    1. Added a new `'argon'` entry to `ModelFamily`; `modelFamilyOf` now classifies any id containing `argon` into it BEFORE the generic `gemini-` gate — previously argon ids folded into the `google` family and their usage silently drained/reported the plain Gemini counter.
    2. `QuotaService.refreshAccountQuota` detects the Argon quota group (its display name still contains "gemini", so the argon gate must win) and ingests its weekly bucket into `quotas.argon`; argon model-level breakdown follows the same family.
    3. GUI quota panel: an **Argon** row renders directly under Gemini ONLY when the backend actually returned argon quota data for that account — free plans and accounts without the Argon permission never see an empty Argon panel. Since Argon is a weekly-only counter today, the ghost "5-hour / —" line is suppressed unless the backend reports one.
    4. `/agy pool` status appends `| Argon N% (weekly)` to the Quota line only for accounts that carry argon data.
    5. Cross-family auto-failover (`autoFallbackModel`) intentionally does NOT target the argon family: it is a paid-plan-only pool and must not become a silent fallback for exhausted Gemini quota.
  - **Tests**: argon model-id classification; argon summary group lands in `quotas.argon` without clobbering `quotas.google`; accounts without argon access carry no argon entry (row hidden).

### 中文 (Chinese)

- **功能：Gemini 4 Argon（Pro/Ultra 专属）现在作为独立的额度家族展示，并显示其单独的周额度。**
  - **背景**：Antigravity 已向付费 Google AI Pro / Ultra 账号开放 **Gemini 4 Argon**，它消耗独立的周额度池（不占用普通 Gemini 额度）。后端在 `retrieveUserQuotaSummary` 中以独立的额度组返回（显示名形如 "Gemini 4 Argon"），并在 `fetchAvailableModels` 中返回 `gemini-4-argon-low/-medium/-high` 模型 ID。
  - **改动**：
    1. `ModelFamily` 新增 `'argon'`；`modelFamilyOf` 在通用 `gemini-` 前缀判定**之前**优先识别包含 `argon` 的 ID —— 此前 argon 模型会被归入 `google` 家族，其用量会错误地挤占/上报普通 Gemini 计数。
    2. `QuotaService.refreshAccountQuota` 识别 Argon 额度组（其显示名仍包含 "gemini"，因此 argon 判定必须优先）并把周额度桶写入 `quotas.argon`；模型级明细同样按该家族归类。
    3. GUI 额度面板：仅当后端确实返回了该账号的 argon 额度数据时，才在 Gemini 下方渲染 **Argon** 面板 —— 免费套餐及无 Argon 权限的账号绝不会看到空的 Argon 栏。由于 Argon 目前只有周额度，后端未上报 5 小时窗口时不再显示幽灵的「5 小时额度 —」行。
    4. `/agy pool` 状态输出仅为携带 argon 数据的账号在 Quota 行尾追加 `| Argon N% (weekly)`。
    5. 跨家族自动故障转移（`autoFallbackModel`）刻意不指向 argon 家族：它是付费专属额度池，不应在 Gemini 额度耗尽时被静默兜底。
  - **测试**：argon 模型 ID 分类；argon 额度组写入 `quotas.argon` 且不覆盖 `quotas.google`；无 argon 权限的账号不产生 argon 条目（面板隐藏）。

---

## 0.4.55 (2026-10-16)

### English

- **Fix: Gemini weekly quota displaying as empty/dash (`—`) after sync.**
  - **Root Cause**: `AGY_ENDPOINTS` placed Google's internal staging endpoint (`https://daily-cloudcode-pa.googleapis.com`) ahead of the official production endpoint (`https://cloudcode-pa.googleapis.com`). While the staging endpoint responds HTTP 200, its `retrieveUserQuotaSummary` output completely omits the `Gemini Models` group (returning only `Claude and GPT models`). Consequently, `QuotaService.fetchQuotaSummary` took the 200 response and locked onto the staging endpoint; `familyQuotas['google']` never received the server's weekly bucket and fell back to model-level 5-hour discovery data (`weeklyFraction: undefined`), resulting in the UI rendering Gemini's weekly quota as `—`.
  - **Resolution**:
    1. Reordered `AGY_ENDPOINTS` to prioritize the official production endpoint `https://cloudcode-pa.googleapis.com`, matching the official `agy` CLI binary.
    2. Added a completeness gate in `fetchQuotaSummary`: if an endpoint returns a partial summary that omits the primary `Gemini Models` group, `QuotaService` continues falling through to the remaining endpoints until a complete summary is obtained, rather than locking onto the partial staging response.
- **Feature/Fix: auto-repair common LLM Mermaid syntax flaws and graceful fallback.**
  - **Auto-repair (`repairMermaidSource`)**: When models produce flowchart/graph diagrams with common pseudo-code syntax flaws (e.g. using `+` to join nodes `A + B --> C + D` instead of `A & B --> C & D`, unquoted subgraph titles with colons/spaces like `subgraph 链条1: 工具打制`, or node labels containing unquoted special characters like `T[人口 > 12]`, `S[私有制: 守罐人]`), the client-side renderer now automatically heals these patterns before passing to Mermaid, enabling diagrams to render successfully without errors.
  - **Graceful fallback for auto-sniffed blocks**: If an unrecognized code block (`代码块`) sniffed as Mermaid fails parsing even after auto-repair, the plugin now silently falls back to displaying it as a normal clean code block without rendering an intrusive `Mermaid render failed:` error banner under it.

- **Fix: DSH "Stop generating" (停止生成) button failing in multi-turn tool continuation spans and queues.**
  - **Root Cause**: While single-turn initial spans wired `options.signal` to process termination, tool continuation spans (`detectContinuation(messages) !== null`) and live run debounce rescue invoked `driveSpan` without forwarding `options.signal`. Furthermore, `driveSpanBody` lacked an `abort` event listener, causing the generator to wait indefinitely on `rec.eventsFrom(from)` even when DSH signaled an abort. Similarly, queued requests blocked on `Semaphore.acquire()` did not observe `signal` cancellations.
  - **Resolution**:
    1. Forwarded `options.signal` across all `driveSpan` callsites (continuation, debounce rescue, and initial span).
    2. Attached an `abort` listener in `driveSpanBody` that immediately calls `rec.requestAbort?.()`, terminates the underlying `agy` process, pushes `{ type: 'finish', reason: { kind: 'aborted' } }` into the chunk queue, and closes the stream iterator cleanly.
    3. Added `signal` cancellation support to `Semaphore.acquire(signal)` and burst throttle backoff to release queued requests immediately upon abort.
- **Fix/Feature: Mermaid rendering swallowing source code, wide layout collapse, and interactive view toggle.**
  - **Root Cause**:
    1. Language detection in `fenceLang` matched DSH's generic banner text `"代码块"`, erroneously treating explicitly tagged ````mermaid```` blocks as untagged generic blocks.
    2. Large multi-subgraph flowcharts using Chromium's default `<foreignObject>` HTML labels collapsed into invisible blank boxes when constrained by `max-width: 100%`.
    3. When Mermaid rendering threw or produced an error SVG, the CSS rule hiding code blocks paired with the suppression of error text resulted in swallowing all content—leaving a completely blank white container.
  - **Resolution**:
    1. Corrected `fenceLang` to inspect code block classes and attributes before falling back to banner labels.
    2. Configured Mermaid with `flowchart: { htmlLabels: false }` to render reliable native SVG `<text>` elements, eliminating the Chromium `<foreignObject>` blank-paint bug.
    3. Added an interactive `查看源码 / 查看图表` toggle button allowing users to switch between the visual diagram and raw Mermaid source code at any time.
    4. Guarded against swallowed content: when rendering fails, the original code remains 100% visible alongside a subtle warning banner, ensuring source content is never lost.

### 中文 (Chinese)

- **修复：DSH 界面中点击「停止生成」在多轮工具调用延续期失效的问题。**
  - **根本原因**：在首轮对话中 `options.signal` 正确绑定了进程终止，但在原生工具镜像调用的后续延续轮次（`detectContinuation` 分支）以及防抖拯救调用中，`driveSpan` 均未向下传递 `options.signal`。此外，`driveSpanBody` 内部没有监听 `signal.abort` 事件，导致用户在 DSH 点击停止时，生成器依旧停在 `eventsFrom` 等待事件流，后台进程未被杀死，界面停止按钮卡住无效。同时跨会话并发信号量 `Semaphore.acquire()` 在排队等待时也未响应取消信号。
  - **解决方案**：
    1. 在所有 `driveSpan` 调用处（工具延续、防抖拯救、首轮启动）完整传递 `options.signal`。
    2. 在 `driveSpanBody` 挂载 `abort` 监听器：一旦收到取消信号，立即触发 `rec.requestAbort?.()` 杀死底层 `agy` 进程，向输出队列推送 `{ type: 'finish', reason: { kind: 'aborted' } }` 并安全关闭队列，使 DSH 的流式迭代器瞬间退出。
    3. 升级 `Semaphore.acquire(signal)` 及并发节流延时，支持在排队中收到 abort 信号时立即退出并清理队列，杜绝无意义挂起。
- **修复/功能：Mermaid 图表内容被吞、超宽图表缩放空白及源码交互式切换。**
  - **根本原因**：
    1. `fenceLang` 语言嗅探提取到了 DSH 顶部横幅文本 `"代码块"`，导致显式声明为 ````mermaid```` 的图表被误当成未指定语言的通用块。
    2. Mermaid 默认使用 HTML `<foreignObject>` 标签渲染文本，在 Chromium / Electron 宿主中遇到多子图超宽流程图（如 >3000px）并应用 `max-width: 100%` 缩放时，极易发生文本排版崩溃或整体空白不渲染的 bug。
    3. 当 Mermaid 渲染报错或生成空图时，由于隐藏原生代码块的 CSS 规则生效且错误提示被隐藏，导致原始代码和图表全部消失，形成一片空白区域（内容被吞）。
  - **解决方案**：
    1. 修正 `fenceLang`：优先读取 `code` 标签 class 及属性，忽略无意义的横幅标签 `"代码块"`。
    2. 优化渲染配置：初始化 Mermaid 时启用 `flowchart: { htmlLabels: false }`，使用原生 SVG `<text>` 渲染节点，彻底规避 Chromium `<foreignObject>` 缩放渲染空白的底层缺陷。
    3. 增加交互式切换工具栏：在渲染图表右上角提供「查看源码 / 查看图表」按钮，用户可随时一键切换查看 Mermaid 原始 Markdown 代码与可视化图表。
    4. 兜底保护机制：若渲染异常，确保原始代码块 100% 完整保留可见，并在上方以友好提示条展示，绝不吞没用户和模型的内容。

- **修复：点击「同步」后 Gemini 周额度显示为空/短横杠（`—`）的问题。**
  - **根本原因**：`AGY_ENDPOINTS` 此前将 Google 内部预演端点（`https://daily-cloudcode-pa.googleapis.com`）排在官方生产端点（`https://cloudcode-pa.googleapis.com`）之前。虽然预演端点返回 HTTP 200，但其 `retrieveUserQuotaSummary` 响应中完全缺失了 `Gemini Models` 额度组（仅返回了 `Claude and GPT models`）。这导致 `QuotaService.fetchQuotaSummary` 命中 200 后锁定该端点，`familyQuotas['google']` 无法获取到官方周配额桶，只能回退使用单模型 5 小时数据（`weeklyFraction` 始终为 `undefined`），前端进而将 Gemini 的周额度渲染为 `—`。
  - **解决方案**：
    1. 调整 `AGY_ENDPOINTS` 顺序：优先请求与官方 `agy` CLI 保持一致的官方生产端点 `https://cloudcode-pa.googleapis.com`。
    2. 增强 `fetchQuotaSummary` 完整性校验门禁：若端点返回的配额摘要缺失了核心的 `Gemini Models` 组，自动顺次下穿到后续端点获取完整摘要，不再过早锁定仅包含第三方模型的残缺响应。
- **功能/修复：Mermaid 常见大模型语法自动自愈修复与优雅降级。**
  - **语法自动自愈（`repairMermaidSource`）**：针对大模型输出流程图时高频出现的伪代码语法瑕疵（例如材料合成中用加号连接 `A + B --> C + D`、包含冒号的子图未加引号 `subgraph 链条1: 工具打制`、节点文本包含特殊字符未加引号 `T[人口 > 12]`、`S[私有制: 守罐人]` 等），客户端在解析前自动自愈修正，直接成功渲染图表。
  - **自动嗅探代码块优雅降级**：对于未显式标注为 ````mermaid```` 的通用代码块（语言标签为 `代码块` 或未指定），若自愈后仍无法解析，安静降级为普通代码块展示，不再在代码下方直接打印刺眼的 `Mermaid render failed:` 错误文本。

## 0.4.54 (2026-10-16)

### English

- **Fix (macOS): complete resolution for recurring modal keychain password prompts.** Older versions (v0.4.41-v0.4.48) accidentally ran `security default-keychain -s <isolated-kc>`, permanently redirecting the user's desktop session `default-keychain`, `login-keychain`, and user search list (`list-keychains -d user`) to a locked per-account keychain under `~/.dsh/agy-accounts/` created with an un-unlockable random passphrase. On modern macOS, `Library/Keychains/login.keychain-db` is also a special-cased filename that SecurityServer associates with the user's OS login password, rejecting empty-passphrase unlocks. The plugin now:
  1. Automatically detects and repairs hijacked `default-keychain`, `login-keychain`, and `list-keychains` on boot (`repairMacSystemKeychain`), restoring the real user login keychain (`~/Library/Keychains/login.keychain-db`) safely and idempotently.
  2. Automatically purges legacy un-unlockable isolated keychains (`purgeStaleIsolatedKeychain`), unregistering them from `securityd` and deleting conflicting files so SecurityAgent never raises unanswerable password dialogs.
- **Feature (Multi-platform): comprehensive cross-platform logic unification.**
  1. **Unified Terminal Launcher (`openAccountTerminal`)**: Fully unified interactive terminal launching across macOS (AppleScript Terminal.app), Windows (`cmd.exe /c start` with `USERPROFILE` + `HOME` environment and `windowsHide: true`), and Linux (adaptive detection across `xdg-terminal-exec`, `x-terminal-emulator`, `gnome-terminal`, `konsole`, `xfce4-terminal`, `alacritty`, `xterm`).
  2. **Unified System Proxy Detection (`detectSystemProxy`)**: Automatically discovers system-wide proxy settings for GUI environments where shell env vars are missing—supporting macOS (`scutil --proxy`), Windows Registry (`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`), Linux desktop (`gsettings` GNOME proxy mode), and fallback environment variables (`ALL_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`).
  3. **Cross-Platform Credential Isolation**: Standardized credential boundaries across platforms—Windows Credential Manager targeted isolation, macOS isolated throwaway keychains with auto-repair, and standard Unix file-based isolation.

### 中文 (Chinese)

- **修复（macOS）：彻底解决钥匙串密码弹窗反复弹出问题。** v0.4.41-v0.4.48 曾调用 `security default-keychain -s <isolated-kc>`，导致用户的桌面会话全局 `default-keychain`、`login-keychain` 以及用户搜索列表被持久化重定向到了 `~/.dsh/agy-accounts/` 下由旧版本生成的随机密码隔离钥匙串中。此外 macOS 的 SecurityServer 会对名为 `login.keychain-db` 的路径做特殊绑定，强制要求系统用户登录密码，导致空密码解锁失败并引发系统 SecurityAgent 弹窗提示输入密码。本次修复：
  1. 插件启动时自动执行 `repairMacSystemKeychain`：检测并修复被篡改的 `default-keychain`、`login-keychain` 与用户搜索列表，自动恢复为用户真实的登录钥匙串（`~/Library/Keychains/login.keychain-db`），幂等且安全。
  2. 自动检测并清理历史遗留的无法解锁的废弃钥匙串（`purgeStaleIsolatedKeychain`），从 `securityd` 会话中彻底注销并删除文件，阻断 SecurityAgent 弹出任何死循环密码框。
- **功能（多平台）：全面梳理并实现 Windows、macOS、Linux 跨平台逻辑统一。**
  1. **多平台统一终端唤醒器（`openAccountTerminal`）**：彻底统一账号登录终端的唤醒逻辑，原生支持 macOS（AppleScript 激活 Terminal.app）、Windows（`cmd.exe /c start` 注入 `USERPROFILE` + `HOME` 隔离目录并设置 `windowsHide: true` 避免控制台闪烁）以及 Linux（自适应探测 `xdg-terminal-exec`、`x-terminal-emulator`、`gnome-terminal`、`konsole`、`xfce4-terminal`、`alacritty`、`xterm` 等各种桌面环境）。
  2. **多平台系统代理自动感知（`detectSystemProxy`）**：针对 GUI 宿主未继承终端 Shell 代理环境变量的场景，全面支持三端系统级代理自动检测——macOS（`scutil --proxy` 解析 HTTP/HTTPS/SOCKS）、Windows（读取注册表 WinINet Internet Settings 代理设置）、Linux（通过 `gsettings` 读取 GNOME 桌面代理配置）以及标准环境变量兜底。
  3. **多平台凭据与隔离统一**：规范各端凭据存储边界——Windows 使用 Credential Manager 目标隔离、macOS 使用独立钥匙串配给加自愈防篡改机制、Linux 使用标准 Unix 用户目录隔离。

## 0.4.53 (2026-10-15)

### English

- **Fix: a NUL byte in a tool result can no longer kill the turn before agy starts.** Tool output that quoted binary content (an agent listing or reading a `.git` directory, a packed object, an image) carried U+0000 into the assembled prompt; because the prompt travels as an `-p` argv element, `spawn()` rejected it with `TypeError [ERR_INVALID_ARG_VALUE]: The argument 'args[16]' must be a string without null bytes` and the turn failed as "failed to spawn agy" before agy was ever launched — the retry re-sent the same history and failed identically, so the session could not make progress. `stripNulBytes()` now removes U+0000 from the rolling digest (per message text), from the final prompt on its single path into `buildArgs` — covering both the argv transport and the `--input-format stream-json` stdin transport — and from the one-shot/compaction prompt after file inlining. Every other control character is legal in argv and is left untouched.

### 中文 (Chinese)

- **修复：工具结果里的 NUL 字节不再让整个轮次在 agy 启动前就崩溃。** 当工具输出引用了二进制内容（agent 列出或读取 `.git` 目录、packed object、图片等）时，U+0000 会被带进拼装好的提示词；提示词以 `-p` 参数进入 argv，`spawn()` 因此抛 `TypeError [ERR_INVALID_ARG_VALUE]: The argument 'args[16]' must be a string without null bytes`，整轮以「failed to spawn agy」失败——重试会重发同一段历史，于是同样失败，会话彻底卡死。现在 `stripNulBytes()` 会从三处移除 U+0000：滚动摘要中每条消息的文本、进入 `buildArgs` 前的最终提示词（同时覆盖 argv 与 `--input-format stream-json` 的 stdin 两种传输）、以及一次性/压缩任务内联文件后的提示词。其余控制字符在 argv 中合法，保持原样。

## 0.4.52 (2026-10-15)

### English

- **Fix: DSH `/goal` infinite continuation loop resolved.** In DSH, `/goal` runs a multi-round state machine (up to 256 rounds) that keeps injecting `<goal_round>` until the agent explicitly invokes `update_goal(action='complete')`. Because `agy` CLI uses its own native tools and terminates after finishing, DSH treated the goal as perpetually active (running up to 93+ rounds). The bridge now intercepts the completion event in goal mode and emits a synthetic `update_goal(complete)` tool-call, properly closing the goal state machine.
- **Feature: DSH `/plan` mode support.** When running in plan mode (prompt containing "You are in plan mode"), the bridge automatically emits the `exit_plan_mode` tool-call carrying the generated plan markdown for user interactive review and approval.
- **Feature: /agy goal command family.** Added `/agy goal [status|complete|pause|resume|clear]` allowing users to inspect the current goal state (ID, revision, objective, round count) or manually control/complete/clear the active goal.
- **Feature: /agy session command family.** Added `/agy session [info|clear]` for inspecting session workspace CWD, bound agy conversation ID, event counts, and safely dropping session bindings without guessing. `/agy clear` is also upgraded to prioritize the current session.
- **Feature: Intelligent quota-expiry-first rotation (Weekly & 5h).** Refactored pool candidate selection: when switching accounts, the pool prioritizes accounts whose weekly quota is expiring soonest (Priority 1: preventing irreversible weekly quota loss), followed by accounts whose 5-hour quota is expiring soonest (Priority 2). Execution maintains seamless sticky sequential drain, continuing on the current account until its quota is exhausted before cleanly advancing to the next optimal candidate.
- **UI: Simplified thinking turn banner.** Replaced verbose `[agy thinking turn · N thinking tokens]` chip with concise `[agy · N tokens]` (or `[agy]` when no count is present), avoiding long headers crowding out the collapsed reasoning summary in DSH.
- **UI: Removed redundant "Set as primary" action.** Dropped the confusing "Set as primary" button from the account cards across all locales. Manual account activation is cleanly handled via the existing "Set as in use" action.

### 中文 (Chinese)

- **修复：彻底解决 DSH `/goal` 目标空转死循环问题。** DSH 的 `/goal` 状态机在模型未调用宿主原生 `update_goal(action='complete')` 前，会在每轮结束后自动注入 `<goal_round>` 启动下一轮（最多 256 轮，曾导致 93+ 轮空转）。由于 agy 是自闭环 Agent 引擎，完成任务后正常退出但不会直接调用 DSH 宿主工具。桥接层新增 `dsh-goal` 协议转换模块，在检测到目标轮次执行完毕后，自动向 DSH 发射 `update_goal(complete)` 工具调用块，使 DSH 目标状态机正常流转至完成态并停止重试。
- **功能：支持 DSH `/plan` 规划模式适配。** 当检测到会话处于规划模式（上下文携带 "You are in plan mode"）时，桥接层在模型生成规划后自动发射 `exit_plan_mode` 工具调用块，将规划 Markdown 提交给 DSH 宿主渲染审核弹窗供用户审批。
- **功能：新增 `/agy goal` 目标管理命令。** 支持 `/agy goal [status|complete|pause|resume|clear]`，可实时查看当前会话的目标状态（目标 ID、版本号、目标描述、已执行轮次/上限），或手动完成、暂停、恢复、清除卡住的目标。
- **功能：新增 `/agy session` 会话管理命令。** 支持 `/agy session [info|clear]`，可精确查看当前 DSH 会话绑定的工作区 CWD、agy 会话 ID、事件总数等信息，或一键清除当前会话的 agy 绑定；同时增强 `/agy clear` 优先清理当前活动会话的绑定。
- **功能：按配额临期优先度智能轮换账号（周额度优先，5小时次优）。** 重构账号轮换调度算法：在切号时，第一优先级优先选取周额度剩余时间最少（最先到期）的账号（避免周硬额度清零浪费），第二优先级选取 5 小时窗口最先到期的账号；同时严格遵循无感黏性消耗原则（只要当前账号的 5 小时或周额度未耗尽绝不切号，耗尽后自动无缝切换下一个最优账号），最大化利用全部账号配额。
- **体验：精简思考过程标签（thinking banner）。** 将冗长的 `[agy thinking turn · N thinking tokens]` 简化为精炼的 `[agy · N tokens]`（无计数时为 `[agy]`），大幅缩减括号内字符宽度，让 DSH 折叠思考栏能够更完整展现具体的思维链与工具摘要。
- **体验：移除冗余的“设为主用”按钮。** 从前端控制台卡片操作栏和各语言包中彻底移除“设为主用”按钮，手动切换账号统一由“设为当前使用”负责，简化界面操作。

## 0.4.51 (2026-10-15)

### English

- **Feature: Per-account Enable / Disable toggles.** Added dedicated Enable / Disable buttons and status badges to each account card in the WebUI console and CLI (`/agy enable-account <id>`, `/agy disable-account <id>`). Disabled accounts are dimmed with a gray "Disabled" badge.
- **Fix: Account rotation and selection strictly skips disabled accounts.** Rotation algorithms (`selectAccount`, `advanceAccount`, sticky sequential drain, round-robin, and fallback model degradation) skip disabled accounts completely.
- **Fix: Cooldown & quota reset fallback never returns a disabled account.** `getActiveAccountId` previously fell back to `primaryAccountId` or the first account without checking `enabled`, which could surface a disabled slot as active; it now only falls back to eligible enabled accounts (or `undefined` if all accounts are disabled).
- **Fix: Background auth reverification skips disabled accounts.** `needsAuthReverify` now checks `account.enabled`, preventing the background quota poller from probing disabled slots.
- **Fix: Detailed error diagnostics when accounts are disabled.** When all or remaining accounts cannot serve a model family, the error message explicitly enumerates disabled slots and informs the user to re-enable them in the console or CLI rather than reporting misleading 0 cooldown/auth counts.

### 中文 (Chinese)

- **功能：每个账号增加启用 / 停用按钮。** 在 WebUI 控制台的每个账号卡片上以及 CLI 命令中增加了启用/停用按钮与操作（`/agy enable-account <id>`、`/agy disable-account <id>`）。停用账号卡片以半透明呈现并标记灰色“已停用”徽章。
- **修复：切号与调度严格跳过停用账号。** 顺次耗尽（sequential）、轮询（round-robin）、主动切号（advanceAccount）、跨家族自动降级（autoFallbackModel）等调度算法在选号时全部严格跳过已停用账号。
- **修复：号池活动指针降级不再回退到已停用账号。** 修复了 `getActiveAccountId` 在全部账号限流时无条件 fallback 到主账号或首个账号导致停用账号被当作当前在用账号的缺陷；现在严格仅回退到已启用的账号（若全部账号均被停用则返回 `undefined`）。
- **修复：后台静默身份复验跳过已停用账号。** `needsAuthReverify` 增加了 `account.enabled` 检查，彻底杜绝后台轮询向 Google 请求复验已停用账号。
- **修复：账号不可用时清晰提示停用状态。** 当全部或部分账号不可用时，错误提示中会明确指出有几个账号处于“已停用”状态，并提示用户在控制台或通过 CLI 重新启用，不再报出误导性的 0 冷却/0 登录错误。

## 0.4.50 (2026-10-14)

### English

- **Fix: the header badge now names the same account as the console.** The session header applied an eligibility fallback chain (any enabled account, else `accounts[0]`) when the server-scheduled slot was cooling down or auth-flagged, so it displayed a DIFFERENT account than the console modal's "in use" badge. The header is a readout, not a picker: it now displays exactly `pool.activeAccountId`, with the dot turning red/amber for auth-required/cooldown states.

### 中文 (Chinese)

- **修复：顶栏徽章与控制台显示同一个账号。** 当服务端调度的账号处于冷却或被标记时，会话顶栏会走降级链（任选其他合格账号，再不行取第 1 个），导致与控制台弹窗的"当前使用"徽章显示不同的账号。顶栏是状态显示器而不是选择器：现在严格显示 `pool.activeAccountId`，账号需重新登录/冷却中时圆点相应变红/变黄。

## 0.4.49 (2026-10-14)

### English

- **Removal: Gemini Web (chat.gemini.google.com) account support is gone.** The whole web-login feature was removed per user request: the reverse-engineered web client, isolated-profile browser capture, the five `/plugins/agy-link/pool/*` web routes, the web execution branch in the adapter, web quota handling, all `web.*` UI (type switcher, browser picker, capture progress, test/re-login buttons, Web badge) and locale strings. Legacy `gemini-web` entries in `pool.json` are dropped automatically on load, with dangling active/primary pointers cleaned up. Existing AGY accounts are untouched.
- **Fix (macOS): keychain password popups are gone for good.** `ensureIsolatedKeychain` never touches the user's global `default-keychain` / search list anymore (the per-account isolated keychain under the account HOME is enough), and `readMacKeychainToken` now targets the real `~/Library/Keychains/login.keychain-db` explicitly instead of whatever the hijacked default pointed at. Stale locked keychains from the pre-0.4.45 random-password era should be deleted once — they are unanswerable prompts by construction.
- **Fix: a dead agy child can no longer crash the whole DSH host.** EPIPE on child stdin arrives asynchronously as an `error` event (the old `try/catch` only guarded sync throws); `startAgyProcess` now attaches a no-op error handler so a `WriteWrap.onWriteComplete write EPIPE` uncaughtException — and the crash dialog — cannot happen from our spawns.
- **Fix: "needs re-login" no longer shows for healthy accounts.** The Gemini-Web error path flagged accounts on bare `401`/`403`/`unauthorized` substrings, quarantining healthy slots whenever transport noise happened to contain those digits; flagged accounts skip background polling, so only a manual sync could disprove the flag. The web branch is gone entirely, and the auth-flag classifier keeps its transport-noise exemptions.
- **Fix: the header badge no longer flashes "AGY (0)" with a grey dot.** The status snapshot is now persisted in `localStorage` and preloaded on mount (stale-while-revalidate), so session switches render the last known account immediately; the truly-cold first render shows a neutral `AGY` placeholder instead of a misleading zero count.

### 中文 (Chinese)

- **移除：Gemini 网页端（chat.gemini.google.com）账号支持。** 应用户要求整体移除网页登录功能：逆向网页客户端、独立 Profile 浏览器捕获、5 个 `/plugins/agy-link/pool/*` 网页路由、adapter 中的网页执行分支、网页配额处理、全部 `web.*` 界面（类型切换、浏览器选择、捕获进度、测试连接/重新登录按钮、Web 徽章）与语言串。`pool.json` 中遗留的 `gemini-web` 账号会在加载时自动剔除，悬空的 active/primary 指针同步清理；现有 AGY 账号不受影响。
- **修复（macOS）：钥匙串密码弹窗彻底消失。** `ensureIsolatedKeychain` 不再触碰用户全局的 `default-keychain` / 搜索列表（账号 HOME 下的隔离钥匙串已足够）；`readMacKeychainToken` 显式指向真实的 `~/Library/Keychains/login.keychain-db`，不再受被篡改默认值影响。0.4.45 之前随机密码时代遗留的锁定钥匙串需手动删除一次——它们天然是无法回答的弹窗。
- **修复：agy 子进程死亡不再拖垮整个 DSH 宿主。** 子进程 stdin 上的 EPIPE 以异步 `error` 事件到达（旧的 `try/catch` 只能挡同步异常）；`startAgyProcess` 现在挂载 no-op 错误监听，`WriteWrap.onWriteComplete write EPIPE` 不可捕获异常与崩溃弹窗不会再由我们的拉起触发。
- **修复：健康账号不再显示"需重新登录"。** 网页版错误路径曾用裸 `401`/`403`/`unauthorized` 子串拉黑账号，传输噪音消息里碰巧带这些数字就隔离健康槽位；被标记账号会被后台轮询跳过，只有手动同步能翻案。该分支已整体移除，拉黑分类器保留传输噪音豁免。
- **修复：顶部徽章不再闪烁灰色 `AGY (0)`。** 状态快照现在持久化到 `localStorage` 并在挂载时预加载（stale-while-revalidate），切换会话立即显示上次的账号；真正冷启动的首帧显示中性 `AGY` 占位，而不是误导性的 0 计数。

## 0.4.48 (2026-10-13)

### English

- **Feature: Google Account email retrieval & verification.** Enhanced browser login CDP extraction and `extractSnlm0e` regex across multi-language Google interfaces (including Chinese `Google 账号 / 帐号`, `WIZ_global_data`, and custom workspace domains). Verified emails are automatically saved and displayed as an email badge on account cards upon addition and connection testing.
- **Feature: Isolated per-account browser profiles.** Each Gemini Web account now runs in a dedicated, isolated browser profile directory (`~/.dsh/agy-accounts/<accountId>/browser-profile`). Multiple accounts maintain independent cookie jars, session stores, and locks, eliminating session cross-contamination and allowing seamless multi-account management.
- **Feature: Dynamic Gemini Web build (`bl`) & update sniffing.** Live sniffing of Google's frontend build label (`bl`, e.g. `boq_assistant-bard-web-server_...`) directly from HTML during login, connection tests, and periodic probes, dynamically passed to `StreamGenerate` RPC. Stale sessions, cookie expirations, and token rotations are automatically detected, with immediate UI alerts and a dedicated re-login button.
- **Feature: Dedicated proxy URL for Antigravity OAuth login.** Added a per-account proxy URL configuration input to the Google Antigravity OAuth tab, consistent with Gemini Web accounts, ensuring reliable authentication in domestic network environments.
- **Feature: Direct model mapping & removed `gemini-3.1-pro` fallback.** Removed the fictional `gemini-3.1-pro` fallback and purged it from `DEFAULT_FALLBACK_MODELS`. Requests directly preserve and map to the exact model selected by the user.
- **Feature: Real-time dynamic model catalog.** Wired `ModelCatalog` updates to notify DSH via `notifyPicker()` (`llm/adapters-updated`), and integrated automatic background refreshes so newly discovered `agy` models immediately appear in the DSH model picker without restarting DSH.
- **Feature: Active model synchronization with DSH composer picker.** When model auto-failover, default resolution, or Gemini Web mapping switches the active model, the new model is synchronized back to the active DSH session (`model/selection`), updating the model chip in the bottom-right corner of the composer.
- **Fix: Eliminated modal screen flickering and refresh loop.** Implemented singleton portal mounting (`registerModalInstance` / `unregisterModalInstance`), moved global modal styles out of the React render tree into a one-time `<head>` injection, and added payload equality guards (`isStatusEqual`) on polling intervals to eliminate duplicate renders and flickering.

### 中文 (Chinese)

- **新增特性：Google 账号邮箱回显与连通性验证。** 全面强化 CDP 浏览器捕获与 `extractSnlm0e` 正则解析，支持中文界面（`Google 账号 / 帐号`）、`WIZ_global_data` 及任意域名 Google 邮箱；添加与测试连接时均自动保存并回显邮箱徽章于卡片上。
- **新增特性：每个账号完全独立的浏览器隔离 Profile。** 每个 Gemini 网页端账号分配并持久化独占的 profile 目录（`~/.dsh/agy-accounts/<accountId>/browser-profile`）；多账号各自拥有独立 Cookie、会话与锁文件，多账号并行登录或切换互不干扰、互不污染。
- **新增特性：动态嗅探 Gemini 官方最新构建版本（`bl`）与状态。** 实时从页面嗅探 Google 最新前端构建版本号（`bl`，如 `boq_assistant-bard-web-server_...`）并动态传递至 `StreamGenerate` RPC；自动捕获 Session 状态变化与凭据失效，卡片提供一键「重新登录」按钮。
- **新增特性：Google Antigravity（OAuth 授权）独立代理配置。** 在 Google Antigravity 添加弹窗中新增独立代理 URL 输入框，与网页端账号保持一致，国内网络环境下直连或代理灵活切换。
- **新增特性：模型精准直接映射与彻底移除 `gemini-3.1-pro`。** 彻底移除虚构的 `gemini-3.1-pro` 强制降级逻辑，并从系统默认候选模型中删除；用户选择什么模型就直接映射到什么模型，原汁原味。
- **新增特性：模型列表无需重启 DSH 实时刷新。** 将 `ModelCatalog` 更新与 `notifyPicker()` (`llm/adapters-updated`) 连通，并引入定期检测与触发式刷新；agy 本地更新模型后，DSH 输入框模型选择器即时自动呈现最新列表，无需重启应用。
- **新增特性：自动切模型实时回显到 DSH 输入框右下角。** 当额度耗尽自动切模型、默认模型解析或网页端模型映射发生时，自动向当前会话广播同步 `model/selection`，使 DSH 右下角模型选框即时同步回显当前真实运行的模型。
- **优化与修复：彻底解决控制台频繁刷新与闪屏问题。** 引入弹窗单例守卫（`registerModalInstance` / `unregisterModalInstance`）防止多头部重复挂载，将全局样式抽离至 `<head>` 单次注入避免全页重排，并在轮询时加入状态深比较（`isStatusEqual`）杜绝无效渲染。

## 0.4.47 (2026-10-13)

### English

- **Merge (2026-10-13): the recovered working tree is back on top of 0.4.46, and Windows pool-credential isolation is real again.** Upstream's line stays the baseline (adapter spawn-window slot ownership, async keychain/Credential-Manager reads, desktop thinking visibility #43, the vendored mermaid renderer with no CDN fallback plus its error-bomb sweep, model visibility, pool/data hardening). Restored on top of it: the Windows Credential Manager handoff described below, the local `/plugins/agy-link/media` route with the image lightbox and decision chips, Windows system-proxy auto-detection (WinINet registry), the pool corruption diagnostics/repair scripts, and the `src/host/wincred.ts` primitives. Merge calls worth knowing: `runner.ts`, `assets/mermaid.min.js`, `src/client/mermaid.ts` and the proxy/keychain test take upstream (equivalent fixes, already hardened — the duplicate mermaid renderer and its tests were dropped); `quota.ts` keeps upstream's async read *and* the durable-store-first primary resolution; the `credentialIsolationLimited` warning (status field, adapter log, settings banner, four locale strings) is gone now that rotation isolates credentials; and the real Credential Manager slot is never touched under `node:test`.
- **Fix (critical): multi-account pools no longer cross-contaminate credentials on Windows, and quota failover works again.** On Windows, `agy.exe` resolves its Google credential from ONE process-global store (Credential Manager target `gemini:antigravity`); `HOME`/`USERPROFILE` are ignored, so a per-account directory does not isolate credentials the way a per-account Keychain does on macOS. The previous handoff logic corrupted a real pool: all four accounts ended up holding the primary's refresh token, every quota row reported the same identity, and clicking "refresh/sync" appeared to replace the main account. Three defects were fixed:
  - The handoff snapshotted "whatever is currently in the slot" as the primary backup. A secondary run could therefore overwrite the backup with a secondary credential, and the next restore installed that secondary as the system-wide login. The primary credential is now resolved from a durable, identity-VERIFIED store (`agy-accounts/.primary-credential.json`) and is never inferred from the live slot.
  - The restore step wrote the slot's content back into the account's token file whenever it differed. While another account owned the slot this copied a FOREIGN credential into the account file. Write-back now requires that the slot still carries THAT account's refresh token; otherwise nothing is written and a warning is logged.
  - Nothing serialized slot ownership, so interactive runs, background quota polls and manual refreshes raced. A process-wide FIFO mutex (`AsyncMutex`) now spans the entire run.
- **Add: a run is refused instead of silently using the wrong account.** `acquireCredentialSlot` throws `SlotUnavailableError` (surfaced as `AGY_ERROR`) when the slot cannot be handed back safely: the primary credential cannot be verified, the secondary has no credential, or the secondary holds the SAME grant as the primary. This stops a corrupted slot from quietly spending the primary's quota.
- **Fix: quota refresh can no longer relabel or overwrite an account.** An isolated account resolved to another slot's email is now quarantined (`authRequired`) instead of being relabeled; an isolated account whose stored credential equals the primary's is quarantined offline before any network call. The durable store is consulted before the volatile slot for the primary, so a mid-handoff slot can no longer make the primary row display a secondary's numbers.
- **Fix: refreshed tokens keep their refresh token and agy's nested on-disk shape.** The writer used to emit a flat `{access_token,expiry}` document when the file did not exist yet, silently DROPPING `refresh_token`. A credential without a refresh token has no stable identity across access-token rotations, which disabled every identity guard. The writer now always emits `{"token":{…},"auth_method":"consumer"}` and preserves the refresh token.
- **Add: identity comparison anchored on the OAuth grant.** `sameCredentialGrant()` requires a refresh token on both sides ("cannot prove it" means "not the same"); adoption of a primary credential now skips candidates without a refresh token so the durable store can never be degraded.
- **Add: corruption diagnostics and repair tooling.** `findDuplicateCredentialIdentities()` reports accounts sharing one login, and the boot log now warns loudly. `scripts/repair-pool.mts` (dry-run by default, `--apply` to write) restores the primary slot and quarantines overwritten accounts; `scripts/verify-credential-store.mts` verifies the store's live identity. Running `pnpm test` no longer touches the real pool directory — credential handling is anchored on `AccountPoolManager.dir` instead of a process-global path.
- **Fix: a malformed `mermaid` block no longer paints Mermaid's own "Syntax error in text" bomb into the page.** Mermaid's standalone renderer appends a temporary `<div id="d<id>">` to `document.body` and, when a diagram fails to parse, draws its built-in error diagram into that div *instead of throwing* — so the failure never reached our `catch`, and the bomb escaped the message card and floated detached at the end of the page. The runtime is now initialized with `suppressErrorRendering: true`, every block is pre-validated with `mermaid.parse(text, { suppressErrors: true })` before `render()` runs, and a sweep removes body-level error diagrams left behind by older client builds. Invalid or still-streaming diagrams simply keep their original code block, and an unchanged failing block is no longer re-parsed on every DOM mutation.

### 中文

- **合并（2026-10-13）：被舍弃的工作区内容重新叠加回 0.4.46，Windows 账号池凭据隔离真正恢复。** 以上游为主线（适配器 spawn 窗口槽位归属、异步钥匙串/凭据管理器读取、桌面端思考可见性 #43、无 CDN 的本地 mermaid 渲染器与其错误炸弹清理、模型可见性、账号池与数据加固），在其之上恢复：下述 Windows 凭据管理器交接、本地 `/plugins/agy-link/media` 路由与图片灯箱/决策芯片、Windows 系统代理自动探测（WinINet 注册表）、账号池串号诊断与修复脚本、以及 `src/host/wincred.ts` 原语。几处取舍：`runner.ts`、`assets/mermaid.min.js`、`src/client/mermaid.ts` 与 proxy/keychain 测试取上游（同类问题已被上游加固，重复的 mermaid 实现与其测试被删除）；`quota.ts` 同时保留上游的异步读取与你的「持久化存储优先」主账号解析；轮巡已能真正隔离凭据，因此 `credentialIsolationLimited` 警告（状态字段、适配器日志、设置面板横幅、四语言文案）全部移除；`node:test` 下绝不触碰真实凭据管理器槽位。
- **修复（严重）：Windows 下多账号池不再串号，额度耗尽切换恢复正常。** Windows 上 `agy.exe` 只从**一个全局凭据槽**（凭据管理器 `gemini:antigravity`）读取 Google 凭据，`HOME`/`USERPROFILE` 被忽略，因此「每账号独立目录」并不像 macOS 的独立钥匙串那样隔离凭据。旧的手递逻辑破坏了一个真实账号池：四个账号全部持有主账号的 refresh token、每一行额度都显示同一个身份、点击「刷新/同步」看起来会把主账号替换掉。本次修复三个缺陷：
  - 旧逻辑把「当前槽里的内容」当作主账号备份快照，于是副账号运行会用自己的凭据覆盖备份，下次恢复就把副账号装成了系统级登录。现在主账号凭据来自**经过身份校验的持久化存储**（`agy-accounts/.primary-credential.json`），绝不从活动槽推断。
  - 恢复阶段只要发现槽内容与账号文件不同就写回账号文件；当槽被别的账号占用时，这会把**别人的凭据**写进该账号文件。现在写回前必须确认槽仍持有**该账号自己的 refresh token**，否则不写并记录警告。
  - 槽的归属完全没有串行化，交互运行、后台额度轮询、手动刷新互相竞争。现在由一个进程级 FIFO 互斥锁（`AsyncMutex`）覆盖整个运行周期。
- **新增：无法安全交接时直接拒绝运行，而不是悄悄用错账号。** `acquireCredentialSlot` 在以下情况抛出 `SlotUnavailableError`（表现为 `AGY_ERROR`）：无法验证主账号凭据、副账号没有凭据、或副账号持有与主账号**相同的授权**。这阻止了被污染的槽偷偷消耗主账号额度。
- **修复：额度刷新不再改名或覆盖账号。** 独立账号解析出的邮箱若属于另一个槽，改为**隔离**（`authRequired`）而不是改名；独立账号的凭据与主账号相同的，在任何网络请求之前就离线隔离。主账号优先读取持久化存储而非易变的槽，中途被交接的槽再也无法让主账号行显示副账号的数字。
- **修复：刷新后的 token 保留 refresh token 与 agy 的嵌套磁盘格式。** 旧写入器在文件不存在时会写成扁平 `{access_token,expiry}`，**静默丢弃 `refresh_token`**。没有 refresh token 的凭据在 access token 轮换后就没有稳定身份，导致所有身份守卫失效。现在固定写入 `{"token":{…},"auth_method":"consumer"}` 并保留 refresh token。
- **新增：以 OAuth 授权为锚的身份比较。** `sameCredentialGrant()` 要求双方都有 refresh token（「无法证明」即视为「不同」）；主账号凭据的采纳会跳过没有 refresh token 的候选，持久化存储因此不会再被降级。
- **新增：串号诊断与修复工具。** `findDuplicateCredentialIdentities()` 报告共享同一登录的账号，启动日志会明确告警。`scripts/repair-pool.mts`（默认 dry-run，加 `--apply` 才写入）恢复主账号槽并隔离被覆盖的账号；`scripts/verify-credential-store.mts` 校验存储的真实身份。`pnpm test` 不再触碰真实账号池——凭据处理改为锚定 `AccountPoolManager.dir` 而非进程级全局路径。
- **修复：语法错误的 `mermaid` 代码块不再把 Mermaid 自带的「Syntax error in text」炸弹图渲染到页面上。** Mermaid 独立版渲染器会向 `document.body` 追加一个临时 `<div id="d<id>">`，图表解析失败时它把内置错误图**画进这个容器而不是抛异常**——失败因此永远到不了我们的 `catch`，炸弹图逃出消息卡片、孤立地漂在页面末尾。现在运行时以 `suppressErrorRendering: true` 初始化，每个代码块在 `render()` 之前先用 `mermaid.parse(text, { suppressErrors: true })` 预校验，并会清理旧客户端版本遗留在 body 层的错误图。语法错误或仍在流式输出的图表只保留原始代码块，同一份失败代码也不再因每次 DOM 变更而反复解析。

## 0.4.46 (2026-10-12)

### English

- **Fix (review cycle 2026-10-12): concurrency-slot leak in the adapter spawn window.** `stream()` acquired a `maxConcurrent` slot and only released it from the process-outcome closure — a caller that abandoned the generator while it was suspended on the burst-spacing throttle (steer abort, DSH closing the stream) dropped the release closure, and each incident permanently leaked one slot until every future run dead-locked in the queue. The spawn window now owns the slot through try/finally, an already-aborted signal short-circuits before spawn, and an abort that lands during the window kills the process immediately instead of running a full turn nobody reads.
- **Fix (review cycle): a stale pool-auth flow could kill the new login or commit a ghost account.** `finishWithCode` resolved against `this.flow` without checking WHICH flow the callback belonged to: flow A's late `exchangeCode` resolution during flow B either failed B with `invalid_state` (deleting B's staging dir) or, worse, wrote A's token file into A's freshly cleaned dir and committed a one-file ghost account. Settlement is now flow-identity-checked.
- **Fix (review cycle): long agy tools no longer look like a frozen session.** ACTIVE tool envelopes now emit a one-time `[agy tool running: …]` note into the reasoning block, so a ten-minute maven build shows live progress instead of silence (the 5-minute heartbeat only ever reached the logs). Subagent reasoning snapshots also stop duplicating the whole transcript (suffix-delta like the thinking branch), and a tool-cut span forwards the last per-call usage sample instead of a hard 0/0 that reset DSH's token meter on every tool hop.
- **Fix (review cycle): synthetic-message filtering can no longer eat the user's real message.** When the sniffed synthetic-looking text is the ONLY user content of the trailing span (a pasted `<system-reminder>` block being the actual question), the bridge now forwards it instead of failing with "request carries no user text" — while an image-only turn still never digs up an older question.
- **Fix (review cycle): pool/data hardening.** `deleteAccount` only ever `rmSync`s directories under the pool base dir (a hand-edited `dir: "~"` used to be deleted recursively); `pool.json` persists through a known-ids merge so web + headless stop erasing each other's accounts (corrupt files are backed up before defaults overwrite them, and persist failures are surfaced on stderr); `/agy add-account` and `POST /pool/add` quarantine the new slot with `authRequired` until the terminal login is verified, so the scheduler can no longer route real runs to an account nobody signed into; a drained quota window with an UNPARSEABLE reset now counts as exhausted in eligibility and rotation instead of "already reset".
- **Fix (review cycle): quota/OAuth robustness.** All Google endpoint calls carry a 10s default timeout (a hung refresh-token/quota endpoint used to park `/agy refresh-quota` for minutes); keychain/Secret Service/Credential-Manager reads are async (`execFileSync` up to 8s used to freeze the whole DSH event loop on every poll); concurrent `getValidAccessToken` calls for one account share one in-flight refresh; quota fractions are clamped to [0,1] with NaN rejected; refreshed token files are written 0600.
- **Fix (review cycle): auth flow lifecycle.** Cancelling during the URL wait now resolves the pending `begin()` (the `/plugins/agy-link/auth` HTTP route used to hang forever), a superseded `begin()` can no longer overwrite the newer flow's state, and the probe/settle timers are cleaned up.
- **Fix (review cycle): agy conversation DB reads.** A missing `sqlite3` binary or oversized/locked DB used to re-spawn sqlite3 on EVERY step event with the failure silently swallowed (cache still marked loaded, so the storm never converged); failures now back off (ENOENT for the full window, transient for 300ms), log once, and concurrent readers share one in-flight load. The DB copy is taken into a private `mkdtemp` dir with 0600 instead of a predictable /tmp path.
- **Fix (review cycle): misc.** The OAuth callback page HTML-escapes the reflected `error` parameter; Windows `openBrowser` refuses URLs containing quotes/newlines before the cmd string build; doctor redaction covers `1//0…` refresh tokens, `AIza…` keys and credentialed proxy URLs, and the config dump scrubs `proxyUrl` credentials; `/agy pool` prints proxy URLs redacted; fallback-source model discovery re-probes at most once per minute instead of spawning `agy models` on every list; fallback conversation-id discovery watches the pool account's isolated HOME; mermaid's CDN fallback is removed entirely (floating-version unsigned script in the app origin) and the mermaid/reasoning overlay observers are disposed through `ctx.effect`.
- **Add: token-speed statistics.** Every recorded event now carries its arrival time; per-step generation windows (≥500 ms) yield `lastTps`/output-weighted `avgTps`/output-token totals on the recording, surfaced through `/agy status` ("last run tokens: N output tokens — avg X tok/s (last generation step: Y tok/s)") and the `lastRun` status payload.
- **Fix (issue #43): thinking and tool activity are no longer invisible on desktop hosts.** Two compounding causes: (1) thought prose comes from the agy conversation SQLite DB, and the reader required the external `sqlite3` CLI — which GUI/desktop hosts often lack on PATH (macOS GUI apps do not inherit the shell PATH; Windows never ships one). The reader now prefers Node's built-in `node:sqlite` (no external binary) and keeps the CLI as fallback, so reasoning text resolves on desktop hosts. (2) When prose is unavailable, high-effort turns rendered nothing at all; a banner-only `[agy thinking turn · N thinking tokens]` chip now streams before the first visible text (and on thinking-only turns), with the real prose appended seamlessly when the DB resolves later — no duplicate banner, no dropped text, and no clutter on tool-heavy steps after text already streamed.
- **Fix (issue #45): Windows pool-credential isolation is now an explicit, visible limitation.** agy on Windows stores its login in the system-wide Credential Manager slot `gemini:antigravity` (go-keyring); HOME isolation moves files only, so every isolated pool account still authenticates — and bills — as the system login. The plugin now (1) exposes `credentialIsolationLimited` in `/plugins/agy-link/status`, rendered as a warning banner in the settings panel, (2) logs once per isolated account when it is selected on Windows, and (3) documents the boundary (and why per-run `CredWrite` slot-swapping is not safe with `maxConcurrent > 1`) in KNOWN-GAPS.md. Full isolation needs an upstream agy change (per-HOME keyring namespace or file fallback when the keyring slot is empty).


- **Fix: the stuck-run heartbeat no longer lies about how long the run has been silent.** With no tool step open the silence clock was seeded from `Date.now()` over an empty map, so the every-5-minutes log permanently claimed "no new output for 1m" while the run had actually been quiet for hours. It now reports the time since the last stdout line (`lastOutputAt`), which is the number a human needs when deciding whether to press Stop.
- **Fix: `agy_tool` no longer blames a "recycled" output for a cursor that never pointed at one.** An out-of-range step index (or a non-tool event) and a genuinely evicted recording both used to return the "recorded output is no longer resident" notice — telling the model that output was lost when it was never recorded at all. The degraded message now states the actual reason ("outside this recording — not recorded yet / not a completed tool step" vs. "the in-memory recording was recycled").
- **Fix: account failover now actually continues the session — including after a completed tool step (the "quota exhausted, turn lost" bug).** DSH re-issues the failed step, and a step that failed inside a tool continuation carried a trailing tool result, so it was resumed from the SETTLED recording and re-emitted the identical failure: a quota/region/auth refusal after any tool call ended the turn while a healthy account was sitting idle (reproduced offline against `test/fake-agy.mjs`). The continuation branch now refuses to re-drive a settled recording whose failure is account-scoped, forgets it, and re-assembles on the next account — inside the same step, with no visible interruption. The failover is bounded (at most `enabled accounts - 1` re-spawns per session per 2 minutes) and never applies to request-level failures, so a deterministic error cannot loop through the pool re-running the user's tools.
- **Fix: transport-shaped "not logged in" is no longer reported as AUTH (the "API 密钥无效 / API key is invalid" hunt).** agy reports "not logged into Antigravity" both for a real sign-out and for a healthy login whose token it could not VALIDATE (live 2026-10-10 14:17: the retry account's token had expired 9 minutes earlier and its refresh died on `Post https://oauth2.googleapis.com/token: EOF`, next to TLS handshake timeouts). The adapter classified that as `AUTH`, which (a) ended the turn on a healthy account, (b) flagged the account for re-login, and (c) made DSH render its `message.failure.auth` label — "API key is invalid" — for a credential that was never the problem. Transport evidence in the auth-shaped stdout banner, stderr or the result envelope now yields a retryable `NETWORK` failure that rotates to the next account and never quarantines a login.
- **Fix: the retry budget follows the pool, and a sign-out can continue on another account.** `maxRetries` was a flat 1, so a 3-account pool could never reach the third account — and the live incident needed exactly that (primary ELIGIBILITY → second account "not signed in" → turn lost, though the third was healthy). The budget is now `min(enabled accounts - 1, 2)`, and `AUTH` is retryable when at least one other account exists (the failed one is flagged `authRequired` and leaves rotation).
- **Fix: soft capacity refusals rotate instead of dead-ending the turn.** "model overloaded" / "experiencing high traffic" used to be a deterministic `AGY_ERROR` — terminal, no rotation, no retry — so a turn died while another account could serve it. They are now `OVERLOADED`: retryable, pointer rotated, and deliberately WITHOUT a cooldown (nothing was spent). The hard-quota matcher also recognises real phrasings it used to miss (`Resource has been exhausted (e.g. check quota).`, `You have exhausted your quota`, `out of quota`, `check quota`), which previously fell through to a bare "agy exited with code 1" on the SAME account.
- **Fix: the idle watchdog no longer kills a run that is demonstrably working.** 12 of the 37 failures in one week of real logs were exactly `agy run was idle for 600000ms without output`, each costing a turn and a resend. stderr now counts as liveness (agy prints progress there), and once a run has produced ANY output the long budget applies (`longToolIdleMinutes`, default 240m) — before the first event the strict `timeoutMs` stays, which is the genuinely wedged / Google-unreachable shape. The 5-minute heartbeat now also covers a silent-but-alive run instead of only open tool steps, so the user can see it is waiting and press Stop.
- **Fix: prompts no longer re-send tool output the live agy conversation already owns, and synthetic harness telemetry is filtered.** A bound conversation was piping prior tool results back into `-p` (a live command line was captured carrying a 6.4 KB Godot simulation dump) — stale output ahead of the actual question, which is one of the ways the model ends up answering the previous work. Tool payloads are now dropped when the conversation already has them (they still ride the prompt on a fresh conversation, where agy has never seen them). Separately, DSH runtime telemetry messages injected with `role: 'user'` (`time-context`, `runtime-context`, `<system-reminder>`) are filtered so timestamps never overwrite the human prompt, and an image-only (text-less) newest message no longer falls back to older questions.
- **Fix: an interrupted turn can no longer make agy answer the message you interrupted.** DSH persists the partial reply of a Stop/steer as a normal assistant message, so the plugin treated the interrupted user turn as answered agy-native history while agy's server-side turn had no finalized reply — the next prompt was just the new message, and the model answered the interrupted one (live: `session-c65a826e` turns 17→19, the user re-asked verbatim with "这个咋不回答呢"). The binding is now flagged `interrupted` when a run is aborted or times out, the next prompt carries an explicit "do not continue that unfinished work" boundary, and a successful turn clears the flag. Images staged by an interrupted run are no longer marked delivered either (re-sending the same screenshot after a Stop was silently deduped away and an image-only follow-up failed with "request carries no user text or images").
- **Fix: a run that already produced its result is no longer killed by the next call.** Steer preemption aborted a process that had already streamed its answer (recording a false `ABORTED` and cutting agy mid-finalize); it now waits briefly for a natural exit and only preempts a still-running turn. The bounded settle wait reports when it expires, and a superseded run's late write-back can no longer regress `lastMessageCount` / `sentImageIds`.
- **Fix: pool and binding robustness.** A partial `pool.json` (account missing `cooldowns`/`quotas`) threw a `TypeError` inside `selectAccount`, so every turn failed with an opaque internal error and no failover — records are normalized on load. Rate limits no longer delete the `(session, account)` binding, so a resumable native conversation is not thrown away for a 15-minute cooldown (only a real sign-out or an agy-side "conversation not found" invalidates it). Conversation adoption from a live run is scoped to the SAME account (adopting account A's id under account B produced a wasted "conversation not found" turn). `sessions.json` now performs the dirty-key merge its own docs promised, so the web and headless hosts stop clobbering each other's bindings. A failed turn reports the last per-call context sample instead of a hard-coded 0/0. ADR-012 no longer claims a flat "zero interruption" fallback with a 10-minute cooldown.

### 中文 (Chinese)

- **修复（2026-10-12 审查周期）：适配器 spawn 窗口的并发槽位泄漏。** `stream()` 取得 `maxConcurrent` 槽位后只由进程结算闭包释放——调用方在突发节流 sleep 处放弃生成器（插话中止 / DSH 关闭流）会直接丢掉 release 闭包，每次事故永久泄漏一个槽位，累积后所有后续请求在队列里死锁。现在 spawn 窗口用 try/finally 持有槽位；已中止的 signal 会在 spawn 前短路；窗口内到达的中止会立刻杀进程，而不是跑完一轮没人读的 turn。
- **修复（审查周期）：滞后的 pool-auth 流程可能杀死新登录或提交幽灵账号。** `finishWithCode` 直接对 `this.flow` 结算、不校验回调属于哪个 flow：用户取消 A 并开始 B 后，A 的 `exchangeCode` 迟到返回，要么以 `invalid_state` 杀掉 B（连带删掉 B 的 staging 目录），要么把 A 的 token 文件写进刚清理的 A 目录并提交一个只剩 token 文件的幽灵账号。现在结算带 flow 身份校验。
- **修复（审查周期）：长时间 agy 工具不再让会话看起来卡死。** ACTIVE 工具信封现在会在推理块输出一次性 `[agy tool running: …]` 进行中注解——十分钟的 maven 构建期间界面有实时进展，而不是只有日志里的 5 分钟心跳。subagent 推理快照改用与 thinking 分支相同的 suffix-delta，不再整段重复；工具切割 span 转发最后一次 per-call 用量样本，不再用硬编码 0/0 在每个工具 hop 重置 DSH 的 token 计量。
- **修复（审查周期）：合成消息过滤不再吞掉用户的真实消息。** 当被嗅探命中的文本是尾随 span 里唯一的用户内容（用户粘贴 `<system-reminder>` 块本身就是要问的问题），桥接现在会转发它，而不是报「request carries no user text」；纯图片轮次依旧不会回捞更早的问题。
- **修复（审查周期）：账号池与数据加固。** `deleteAccount` 只会删除池 baseDir 下的目录（手改 `dir: "~"` 曾会被递归删除）；`pool.json` 持久化改为 known-ids 合并，web 与 headless 不再互相清掉对方账号（损坏文件先备份再被默认值覆盖，写盘失败打到 stderr）；`/agy add-account` 与 `POST /pool/add` 在登录验证通过前用 `authRequired` 隔离新槽位，调度器无法再把真实 run 路由到没人登录过的账号；额度耗尽但 reset 时间不可解析时按「已耗尽」参与资格判定与轮换，而不是「已重置」。
- **修复（审查周期）：配额 / OAuth 健壮性。** 所有 Google 端点调用默认 10s 超时（挂死的 refresh-token / 配额端点曾让 `/agy refresh-quota` 卡死数分钟）；钥匙串 / Secret Service / Windows 凭据管理器读取全部异步化（`execFileSync` 最长 8s 曾在每个轮询周期冻结整个 DSH 事件循环）；同账号并发 `getValidAccessToken` 共享一次 in-flight 刷新；配额比例钳制到 [0,1] 并拒绝 NaN；刷新后的 token 文件以 0600 落盘。
- **修复（审查周期）：登录流程生命周期。** URL 等待期间取消会 resolve 挂起的 `begin()`（`/plugins/agy-link/auth` HTTP 路由曾永久挂起）；被取代的 `begin()` 不会再覆盖新流程状态；probe/settle 计时器均已清理。
- **修复（审查周期）：agy 会话数据库读取。** 缺 `sqlite3` 或库超大/被锁时，之前每个 step 事件都会重新 spawn 一次 sqlite3 且失败被静默吞掉（缓存仍标记 loaded，风暴永不收敛）；现在失败退避（ENOENT 按整个缓存窗口、瞬时失败 300ms）、告警一次、并发读者共享一次 in-flight 加载；DB 拷贝改为私有 `mkdtemp` 目录 + 0600，不再落在可预测的 /tmp 路径。
- **修复（审查周期）：其他。** OAuth 回调页对反射的 `error` 参数做 HTML 转义；Windows `openBrowser` 在拼 cmd 字符串前拒绝含引号/换行的 URL；doctor 脱敏覆盖 `1//0…` refresh token、`AIza…` key 与带凭据的代理 URL，config dump 会抹掉 `proxyUrl` 凭据；`/agy pool` 打印脱敏后的代理；fallback 模型目录每分钟最多重探一次（未登录时不再每次列表调用都 spawn `agy models`）；会话 id 兜底发现改为监视池账号隔离 HOME；彻底移除 mermaid 的公网 CDN 回退（应用 origin 内的浮动版本无签名脚本），mermaid/reasoning 的 overlay observer 通过 `ctx.effect` 释放。
- **新增：token 速度统计。** 每条录制事件现在带到达时间；≥500ms 的分步生成窗口给出 `lastTps` / 按输出加权的 `avgTps` / 输出 token 总量，通过 `/agy status`（「last run tokens: N output tokens — avg X tok/s」）与 `lastRun` 状态载荷暴露。
- **修复（issue #43）：桌面端不再看不到思考过程与工具活动。** 两个叠加原因：(1) 思维正文来自 agy 会话 SQLite 库，而读取器依赖外部 `sqlite3` CLI——桌面/GUI 宿主的 PATH 经常没有它（macOS GUI 应用不继承 shell PATH，Windows 从不自带）。读取器现在优先用 Node 内置的 `node:sqlite`（无需外部二进制），CLI 退居兜底，桌面端也能解析出推理文本。(2) 拿不到正文时高强度轮次此前什么都不渲染；现在首段可见文本之前（以及纯思考轮次）会先流出 `[agy thinking turn · N thinking tokens]` 横幅，DB 正文稍后解析出来时无缝追加——不重复横幅、不丢文本，正文已开始后也不在工具密集步骤上刷屏。
- **修复（issue #45）：Windows 号池凭据无法隔离现在是明确、可见的已知限制。** Windows 上 agy 把登录存进系统级 Credential Manager 的单一槽位 `gemini:antigravity`（go-keyring）；HOME 隔离只隔离文件，所有池账号实际仍以系统登录认证与扣额度。插件现在 (1) 在 `/plugins/agy-link/status` 暴露 `credentialIsolationLimited` 并在设置面板渲染警告横幅，(2) Windows 下选中隔离账号时告警一次，(3) 在 KNOWN-GAPS.md 记录边界（以及为何 `maxConcurrent > 1` 时逐 run 的 `CredWrite` 槽位互换不安全）。彻底解决需要上游 agy 改动（按 HOME 命名空间的 keyring，或 keyring 槽位为空时回落文件）。


- **修复：卡死 run 的心跳日志不再谎报静默时长。** 当没有未完成的工具步骤时，静默时钟从一个空 map 上的 `Date.now()` 起算，于是每 5 分钟一次的日志永远显示「无新输出 1m」，而 run 实际已经安静了数小时。现在报告的是距最后一条 stdout 行的真实时长（`lastOutputAt`）——这正是用户决定是否按 Stop 时需要的数字。
- **修复：`agy_tool` 不再把「从未指向过任何步骤的游标」归因为「输出被回收」。** 越界的 step 索引（或非工具事件）与真正被淘汰的录像此前返回同一句「录制输出已不在内存中」——告诉模型输出丢了，而它其实从未被录制过。降级消息现在说明真实原因（「索引在此录像范围之外——尚未录制 / 不是已完成的工具步骤」vs「内存中的录像已被回收」）。
- **修复：账号故障转移现在真的能续上会话——包括在工具步骤之后（「额度用完、整轮作废」问题）。** DSH 重发失败步骤时，如果失败发生在工具续跑 span 内，消息尾部带着工具结果，于是适配器从**已 settle** 的录像里恢复、把同一个失败原样重放一遍：任何在工具调用之后出现的额度/地区/认证拒绝都会让整轮失败，而旁边还有健康账号闲着（已用 `test/fake-agy.mjs` 离线复现）。现在续跑分支拒绝重放「账号级失败的已 settle 录像」，改为丢弃它并在下一个账号上重新组装——仍在同一步内完成，用户看不到中断。故障转移有界（每会话每 2 分钟最多 `启用账号数 - 1` 次重发），且绝不适用于请求级失败，因此确定性错误不会在账号池里反复重跑用户的工具。
- **修复：传输形态的「未登录」不再被报成 AUTH（「API 密钥无效」误导）。** agy 对于真正的登出、以及**无法校验** token 的健康登录，都会说「not logged into Antigravity」（线上 2026-10-10 14:17：重试账号的 token 早 9 分钟就过期，刷新死在 `Post https://oauth2.googleapis.com/token: EOF`，同时伴随 TLS 握手超时）。适配器把它归类为 `AUTH`，后果有三：(a) 在健康账号上终止本轮；(b) 把该账号标记为「需重新登录」；(c) 让 DSH 渲染 `message.failure.auth` 文案——「API 密钥无效」——而凭据从来不是问题。现在，只要认证形态的 stdout banner、stderr 或结果信封里出现传输层证据，就会得到可重试的 `NETWORK` 失败：轮换到下一个账号，且绝不隔离任何登录状态。
- **修复：重试预算跟随账号池，登出也能在另一个账号上继续。** `maxRetries` 原先固定为 1，3 账号池永远到不了第三个账号——而线上事故恰好需要它（主账号 ELIGIBILITY → 第二账号「未登录」→ 整轮丢失，尽管第三个账号健康）。现在预算是 `min(启用账号数 - 1, 2)`；当至少还有一个账号时 `AUTH` 可重试（失败账号被标记 `authRequired` 并退出轮换）。
- **修复：软容量拒绝改为轮换，而不是直接终止本轮。** 「model overloaded」/「experiencing high traffic」原先归类为确定性 `AGY_ERROR`——终止、不轮换、不重试——于是明明还有别的账号可用，本轮却失败了。现在它们是 `OVERLOADED`：可重试、指针已轮换、且**故意不加冷却**（没有消耗任何额度）。硬额度识别也补上了过去漏掉的真实措辞（`Resource has been exhausted (e.g. check quota).`、`You have exhausted your quota`、`out of quota`、`check quota`）——这些以前会退化成一句「agy exited with code 1」，并且重试仍打在同一个已耗尽账号上。
- **修复：空闲看门狗不再杀掉「明显还在干活」的 run。** 真实日志一周内 37 次失败里有 12 次正是 `agy run was idle for 600000ms without output`，每次都赔上一轮和一次重发。现在 stderr 也算活跃（agy 会把进度写在 stderr），并且只要 run 产出过任何输出就适用长预算（`longToolIdleMinutes`，默认 240 分钟）——首个事件之前仍用严格的 `timeoutMs`，那才是真正卡死/连不上 Google 的形态。5 分钟心跳也从「仅有未完成工具步骤」扩展为覆盖「安静但存活」的 run，用户能看到它在等，并可以按 Stop。
- **修复：提示词不再重发当前 agy 会话已有的工具输出，并严格过滤 DSH 合成遥测消息。** 已绑定的会话会把历史工具结果重新塞回 `-p`（线上抓到一条命令行里带着 6.4 KB 的 Godot 模拟输出）——陈旧输出排在真正的问题前面，这正是模型转去回答「上一件事」的原因之一。现在会话已拥有工具输出时不再重发（全新会话仍会带上，因为那时 agy 从未见过）。此外，DSH 在运行时高频注入的 `role: 'user'` 合成遥测消息（如 `time-context` 时间戳、`runtime-context` 上下文快照、`<system-reminder>` 等）现在会被严格过滤，彻底解决时间戳冲掉真实用户任务导致 agy 忽略最新输入的问题；纯图片（无文本）的最新消息也不再回溯拾取旧问题。
- **修复：被中断的轮次不会再让 agy 回答你打断的那条消息。** DSH 会把 Stop / 插话时的半截回复当作普通 assistant 消息持久化，于是插件把「被打断的用户轮次」当成 agy 原生历史（而 agy 服务端那一轮并没有最终回复）——下一条提示词只有新消息，模型却去回答被打断的那条（线上 `session-c65a826e` 第 17→19 轮，用户原样重问并追问「这个咋不回答呢」）。现在 run 被中断或超时时会在 binding 上标记 `interrupted`，下一条提示词带上明确的「不要继续那件未完成的事」边界，成功一轮后清除该标记。被中断的 run 暂存的图片也不再被记为「已投递」（Stop 之后重发同一张截图会被静默去重，纯图片追问则直接报「request carries no user text or images」）。
- **修复：已经产出结果的 run 不会再被下一次调用杀掉。** 插话抢占原先会中止一个已经流完答案的进程（记为假的 `ABORTED`，并把 agy 的收尾切断）；现在会短暂等待它自然退出，只抢占仍在运行的轮次。有界的 settle 等待在超时时会记录日志，被取代的 run 的迟到回写也无法再回退 `lastMessageCount` / `sentImageIds`。
- **修复：账号池与会话绑定的健壮性。** 残缺的 `pool.json`（账号缺 `cooldowns`/`quotas`）会让 `selectAccount` 抛 `TypeError`，导致每一轮都以不透明的内部错误失败、且完全没有故障转移——现在加载时会规范化记录。限流不再删除 `(会话, 账号)` 绑定，因此不会为了 15 分钟冷却丢掉一个可续跑的原生会话（只有真正的登出或 agy 侧「conversation not found」才会作废它）。从存活 run 采纳会话 id 时限定为**同一账号**（把账号 A 的 id 用到账号 B 上会产生一次白跑的「conversation not found」）。`sessions.json` 现在真正实现其文档承诺的 dirty-key 合并，web 与 headless 宿主不再互相覆盖绑定。失败的轮次会报告最后一次 per-call 上下文用量，而不是硬编码的 0/0。ADR-012 不再声称「零中断」的平铺回退与 10 分钟冷却。

### English (continued)

- **Fix: a long-running span can no longer lose its recording to the shared run registry (`no recorded agy run`).** `RunRegistry` kept only the 8 most recently **created** runs (global FIFO across every DSH session). A run whose span waited hours on a wedged agy tool step (e.g. a headless test scene that hit a script error and never quit) was evicted while it was still in flight, and the `agy_tool` mirror call the span had already emitted — `agy_tool({run, step})` — failed with "no recorded agy run", which sent the model off to debug the bridge instead of finishing the user's task (flash-blast incident, 2026-10-10; the same shape recurred on 2026-10-09). The registry now (1) pins a run for the whole lifetime of the span driving it, (2) exempts pinned and unsettled runs from eviction, (3) never evicts the most recent entry, and (4) `remember()` now refreshes recency (delete-then-set) instead of silently keeping the old slot. Spans re-register their recording when they start and when they finish, so the run an `agy_tool` dispatch addresses is always resident, while memory stays bounded by evicting the oldest settled, unpinned run.
- **Fix: a missing recording now degrades instead of throwing a harness-internal error at the model.** `agy_tool` returning `no recorded agy run` was unrecoverable for the agent: it read the error as an environment fault and spent a whole turn reverse-engineering the plugin bundle (including a stale published copy from the pnpm store). When a run's recording is gone the mirror now returns an explicit, task-facing notice stating that the step did run, that its replay is unavailable, that there is nothing to debug, and that the operation can simply be re-run — then the agent continues its real work.
- **Add: configurable long-tool idle budget + stuck-tool heartbeat.** The watchdog raise for open tool steps (previously hard-coded to the ≥ 4 h print-mode ceiling) is now `longToolIdleMinutes` / `DSH_AGY_LONG_TOOL_IDLE_MINUTES` (default 240; `0` disables the raise so a wedged tool fails the turn after `timeoutMs` instead of holding the session for hours). While any tool step is open the adapter now logs a heartbeat every 5 minutes (open count + age + budget), so a stalled turn is visible instead of looking like a dead session.
- **Fix: `toolStepBrief` reads `CommandLine`.** The code-mode/step preview for `run_command` steps showed "run command" whenever agy sent the modern `CommandLine` key; it now shows `$ <command>` like the native card does.
- **Fix: cross-conversation & cross-account assistant replies are now digested when returning.** In multi-account pool scenarios where turns alternated between accounts, an assistant message emitted under another agy conversation id was previously ignored by `isForeignAssistant` (because `provider` was identically `antigravity`). The returning conversation never saw that intervening answer in its context digest. `isForeignAssistant` now verifies `source.replayState` conversation IDs against the current binding, guaranteeing complete cross-conversation context.
- **Fix: `forwardSystemPrompt` falls back to `role: 'system'` messages.** When `options.system` is omitted on `GenerateOptions` but system instructions are provided as an explicit system message in the chat history, the prompt now correctly includes the system instructions.
- **Add: native card presentations for web search, URL fetching, task management, scheduling, and subagents.** Mirrored cards and step previews now cleanly project `search_web`, `read_url_content` / `web_fetch`, `manage_task`, `schedule`, and `invoke_subagent` / `send_message`, avoiding generic raw JSON fallbacks. `TerminalResultView` also extracts process exit codes (`The command exited with code X`) from `run_command` output to render native status pills in DSH terminal cards.

### 中文（续）

- **修复：长时间运行的 span 不会再因为共享 run 注册表而丢失录像（`no recorded agy run`）。** `RunRegistry` 原先只按**创建顺序**保留最近 8 条 run（跨全部 DSH 会话的全局 FIFO）。当某条 run 的 span 因为 agy 工具步骤卡死（例如无头测试场景脚本报错后不退出）等待数小时，它会在仍在飞行时被淘汰，而该 span 已经排好队的 `agy_tool({run, step})` 镜像调用随即报 "no recorded agy run"——模型据此掉头去调试桥接插件，而不是继续用户的任务（flash-blast 事故，2026-10-10；2026-10-09 出现过同样形态）。现在注册表：(1) 在 span 驱动期间**钉住**该 run；(2) 被钉住与未 settle 的 run 免于淘汰；(3) 永不淘汰最近使用的那一条；(4) `remember()` 改为真正的 `delete` 再 `set`，刷新最近使用顺序而不是原地保留旧位置。span 在启动与结束时都会重新登记自己的录像，因此 `agy_tool` 派发时寻址的 run 必定仍在内存中，同时内存仍通过淘汰「最老的、已 settle 且未钉住」的 run 保持有界。
- **修复：录像缺失时改为优雅降级，而不是向模型抛桥接内部错误。** `agy_tool` 返回 `no recorded agy run` 对 agent 来说不可恢复：它把该错误理解为环境故障，整轮都在逆向插件产物（还是一份 pnpm store 里的旧发布副本）。现在录像不存在时，镜像工具返回一条明确面向任务的提示：该步骤确实执行过、只是回放不可用、这里没有可调试的东西、需要输出就重跑一次同样的操作——随后 agent 继续原本的工作。
- **新增：可配置的长工具空闲预算 + 卡死工具心跳。** 未完成工具步骤期间的空闲预算（原先硬编码为 ≥ 4 小时的 print-mode 上限）现在是 `longToolIdleMinutes` / `DSH_AGY_LONG_TOOL_IDLE_MINUTES`（默认 240；设为 `0` 表示不抬高预算，卡死的工具会在 `timeoutMs` 后让本轮失败，而不是把会话挂住数小时）。只要存在未完成的工具步骤，适配器每 5 分钟记录一条心跳（未完成数量 + 最久时长 + 当前预算），让卡住的轮次可见，而不是看起来像会话已死。
- **修复：`toolStepBrief` 会读取 `CommandLine`。** 当 agy 发送新式 `CommandLine` 键时，`run_command` 步骤的 Code Mode / 预览标题只会显示 "run command"；现在与原生卡片一致，显示 `$ <命令>`。
- **修复：跨会话 / 跨账号的助理回复在切回时现在会被完整消化（跨会话上下文丢失漏洞）。** 在多账号池轮换场景下，当某轮切到备用账号并在新 agy 会话中回答后，切回原账号会话时，由于原先 `isForeignAssistant` 仅比对 `provider !== 'antigravity'`，导致另一会话产出的 assistant 回复被误认为“本机历史”而从补充摘要中剔除，使原会话完全缺失该轮的回答上下文。现在通过对比 `source.replayState` 中的会话 ID，跨会话回复会准确作为外部上下文消化到提示词中。
- **修复：`forwardSystemPrompt` 在 `options.system` 缺省时自动回退读取 `role: 'system'` 消息。** 当宿主未在选项顶层传入 `options.system`、但在消息历史中携带了系统指示时，提示词现在仍能准确拼接系统指示。
- **新增：全面支持网页搜索、网页抓取、后台任务管理、定时任务及子 Agent 的原生工具卡片渲染。** 镜像卡片与步骤摘要现已原生支持 `search_web`、`read_url_content` / `web_fetch`、`manage_task`、`schedule` 以及 `invoke_subagent` / `send_message`，避免退化为生硬的 raw JSON；终端卡片 `TerminalResultView` 现在会从 `run_command` 输出中提取真实退出码（`The command exited with code X`），以便 DSH 渲染原生状态药丸。

## 0.4.45 (2026-10-10)

### English

- **Fix (macOS): `ensureIsolatedKeychain` no longer causes modal SecurityAgent password popups on startup (issue #42).** On macOS, `ensureIsolatedKeychain` applied `security set-keychain-settings` on existing isolated keychains on every boot and spawn. When the keychain was locked across app restarts, macOS's SecurityAgent raised blocking GUI dialogs demanding the password for each account — an unanswerable prompt because the isolated keychain was created with an ephemeral random passphrase. The settings (never auto-lock, no timeout) are already persisted on creation, so `ensureIsolatedKeychain` now returns `false` immediately when the keychain file exists on disk, never poking the security CLI again. New keychains are also provisioned with an empty passphrase (`-p ""`) and unlocked upon creation.
- **Fix: reasoning thinking thoughts arriving asynchronously are no longer dropped (issue #43).** In `EventMapper`, the thinking announcement gate prematurely consumed `thinkingAnnounced` when `thoughtTokens > 0` even before thought prose had finished resolving from the SQLite database. Later fragments or DONE tails carrying the resolved thought prose were subsequently dropped as "already announced". The announcement gate now only marks thoughts as announced when thought text is actually present. In addition, `readStepThoughts` in the adapter now adds a retry interval to accommodate SQLite WAL flush latencies during active model generation.
- **Fix (Mermaid): prevent "Syntax error in text" bomb SVG from leaking into the document body.** When a code block containing invalid diagram syntax was processed, Mermaid's fallback error-renderer appended a 2412px-wide SVG with a bomb icon directly into `document.body`. Due to an internal throw before cleanup in Mermaid v11, the leaked elements remained permanently attached to the window footer. `mermaid.initialize` now sets `suppressErrorRendering: true`, pre-validates syntax using `api.parse()`, passes a scoped mount container to `api.render()`, unconditionally sweeps temporary and stray elements (`#dagy-mmd*`, `#iagy-mmd*`) in a `finally` block, and injects protective CSS preventing body-level leaked nodes from rendering.

### 中文 (Chinese)

- **修复 (macOS)：`ensureIsolatedKeychain` 不再在每次启动时触发 SecurityAgent 钥匙串密码弹窗（issue #42）。** 在 macOS 上，`ensureIsolatedKeychain` 原先在每次 DSH 启动和进程拉起时都会对已存在的隔离钥匙串执行 `security set-keychain-settings`。当钥匙串在应用重启后处于锁定状态时，macOS 的 SecurityAgent 会对每个隔离账号弹出阻塞式系统密码框——由于此前钥匙串是使用未持久化的随机密码创建的，用户输入任何密码都无法通过。钥匙串的“永不自动锁”设置在首次创建时已持久化落盘，因此当钥匙串文件已存在时，`ensureIsolatedKeychain` 现在直接返回 `false`，绝不再调用 security CLI；新建钥匙串时也改用空密码（`-p ""`）创建并立即静默解锁。
- **修复：异步从数据库解析的思考过程正文不再被静默丢弃（issue #43）。** 在 `EventMapper` 中，思考公布逻辑原先只要检测到 `thoughtTokens > 0`，即使 SQLite 中的思考正文尚未完成异步提取，也会过早消耗 `thinkingAnnounced` 标记，导致后续分片或 DONE 尾包即使成功提取到了思考正文也被判定为“已公布”而直接丢弃。现在公布标记仅在实际存在思考正文时才消耗；同时适配器中的 `readStepThoughts` 增加了重试等待，以包容模型生成期间 SQLite WAL 写入的延迟。
- **修复 (Mermaid)：彻底解决 Mermaid 语法错误导致巨大的“Syntax error in text”炸弹图标残留在窗口底部的问题。** 当代码块包含不合法的图表语法时，Mermaid 内部的兜底错误渲染逻辑会向 `document.body` 追加一个 2412px 宽的巨大炸弹图标（💣）SVG；由于 Mermaid v11 在内部抛错前未执行清理，该临时元素会永久留在窗口底部污染界面。现在初始化时开启了 `suppressErrorRendering: true`，在渲染前通过 `api.parse()` 预校验语法，向 `api.render()` 传入局部挂载容器，在 `finally` 块中无条件清理临时节点（`#dagy-mmd*`、`#iagy-mmd*`），并通过安全 CSS 全面隐藏逃逸到 body 层级的任何错误元素。

## 0.4.44 (2026-10-09)

### English

- **Fix: a conversation stalled on a tool step no longer dead-ends after a host restart.** Continuation spans resolve their run from an **in-memory** `RunRegistry`; after DSH restarts (or the run is evicted) the recording is gone, and `stream()` used to fail that turn — and every retry of it — with "agy run … is no longer available (server restarted?) — please resend your message", an advice that could never succeed because the stale tool result stays at the end of the message list. The adapter now logs a warning and falls back to fresh-turn prompt assembly instead: the history digest carries the recorded tool result, and the session's `sessions.json` binding still points at the same agy conversation, so the next turn heals the conversation with no user action. Related hardening in the same change: (1) the `agy_tool` mirror now bypasses DSH's auto-review / permission gates via a `tools/pre-execute` hook (it only replays output agy already executed — routing it through the reviewer caused redundant review LLM calls, timeouts, and crashes on reviewer tool-call endings); (2) review-mode calls (`REVIEW_POLICY` system prompt) and calls with explicit `tools: []` are treated as auxiliary and never cut spans on tools; (3) on Windows, `.mjs`/`.js`/`.cjs` bins are spawned via `process.execPath` instead of failing with `EFTYPE` (this also makes the full test suite pass natively on Windows — the 33 pre-existing platform failures are gone). (PR #40)
- **Add: hide models from the DSH model picker (`hiddenModels`).** The Antigravity settings section (below account-pool scheduling) now renders a "Model visibility" row with one toggle per known model: hidden models disappear from the `/model` picker, everything else stays visible (deny-list semantics, so newly discovered models appear by default). Hiding is picker-only by design — `resolveModel` still accepts hidden ids, so in-flight sessions and direct model references keep working, and no catalog-cache invalidation is needed. The list is served from `/status` (`catalogModels` + `hiddenModels`) through the same sanitizer that feeds `listModels`, so the UI and the picker can never disagree; writes go through the existing `POST /config` allowlist (validated as an array of model ids) and persist to the runtime-overrides file immediately. `DSH_AGY_HIDDEN_MODELS` (comma-separated) also works as an env fallback. The plugin now also emits the payload-free `llm/adapters-updated` event whenever picker output can change (`hiddenModels` writes, boot-probe discovery, re-login, manual quota refresh) — the webview picker caches its catalog snapshot and only re-reads after that event, so without it toggles would not show up until the next app restart. (PR #39)
- **Fix: the Windows node-shim spawn merged from #40 now really runs the script instead of booting a second app instance.** `process.execPath` is the Electron binary in the packaged desktop host, so the `isNode` branch now sets `ELECTRON_RUN_AS_NODE=1`; plain node ignores the variable, so POSIX and the test suite are unaffected.

### 中文 (Chinese)

- **修复：停在工具步骤上的会话在宿主重启后不再进入死胡同。** 续接 span 依赖的 run 录像存放在**纯内存**的 `RunRegistry` 里;DSH 重启(或录像被淘汰)后录像即消失，`stream()` 会让该轮失败——而且每次重试都失败，报 "agy run … is no longer available (server restarted?) — please resend your message"。这个"请重发消息"的建议永远不可能成功：失效的工具结果始终钉在消息列表末尾，续接检测每轮都命中同一个 runId。现在适配器会记录一条警告并**回退到全新轮次的 prompt 组装**：历史 digest 携带已记录的工具结果，会话在 `sessions.json` 里的 conversation 绑定仍指向同一个 agy 会话，下一轮即自动自愈，无需用户做任何事。同一批提交中的相关加固:(1) `agy_tool` 镜像现在通过 `tools/pre-execute` 钩子绕过 DSH 的 auto-review / 权限门(它只是重放 agy 已经执行过的输出——送审会导致重复审查 LLM 调用、审查超时，以及审查员以 tool-calls 结尾时的崩溃);(2) 审查模式调用(`REVIEW_POLICY` 系统提示)与显式 `tools: []` 的调用按辅助调用对待，不再在工具步骤上切分 span;(3) Windows 下 `.mjs`/`.js`/`.cjs` 形式的 bin 改为经 `process.execPath` 启动，不再触发 `EFTYPE`(这也让整个测试套件在 Windows 上原生全绿——33 个既有平台失败清零)。（PR #40）
- **新增：在 DSH 模型选择器中隐藏指定模型（`hiddenModels`）。** Antigravity 设置区（号池调度下方）新增"模型显示"一行，每个已知模型一个开关：关闭的模型从 `/model` 选择器中消失，其余照常显示（黑名单语义——新发现的模型默认可见）。隐藏只作用于选择器：`resolveModel` 仍接受被隐藏的模型 id，进行中的会话与直接引用不受影响，也无需清空模型目录缓存。模型列表由 `/status`（`catalogModels` + `hiddenModels`）提供，与 `listModels` 共用同一清洗逻辑，UI 与选择器永远不会不一致；写入走现有 `POST /config` 白名单（校验必须是模型 id 数组），立即持久化到 runtime-overrides 文件。环境变量 `DSH_AGY_HIDDEN_MODELS`（逗号分隔）亦可作为回退。插件现在会在所有会影响选择器输出的时机发出无负载的 `llm/adapters-updated` 事件（`hiddenModels` 写入、启动探测发现模型、重新登录、手动刷新额度）——webview 的模型选择器缓存目录快照、只在该事件后重读，缺少它时开关要到下次重启应用才会生效。（PR #39）
- **修复：合入自 #40 的 Windows node 脚本启动现在真正执行脚本，而不是再启动一个 App 实例。** 打包桌面端里 `process.execPath` 是 Electron 二进制，因此 `isNode` 分支现在会设置 `ELECTRON_RUN_AS_NODE=1`；纯 node 会忽略该变量，POSIX 与测试不受影响。

## 0.4.43 (2026-10-06)

### English


- **Fix (Windows): Chinese tool output is no longer mangled (issue #37).** Windows pipes carry bytes in the child's console code page: on a zh-CN system agy captures pwsh output as CP936 (GBK), and the plugin decoded every stream as UTF-8 — so the Chinese refusal text arrived as mojibake, and because that text is what agy stores in its conversation database the damage was permanent. stdout/stderr are now read as raw bytes and decoded **per line** through the console code page (`chcp` probe → GBK/Big5/Shift_JIS/EUC-KR/Windows-125x), falling back to UTF-8 whenever a line is valid UTF-8; POSIX behaviour is bit-for-bit unchanged (the probe returns `utf-8`). Lines — not chunks — are the decoding unit because a multi-byte character can straddle a chunk boundary but never a newline.
- **Fix: `dsh plugin add git+https://…` installs now build the plugin (issue #38).** `dist/` is not committed and only `prepack` existed, which never runs for git dependencies — so a hub/git install produced a package without `dist/` and failed to load. A `prepare` script now builds on git installs (npm/pnpm install devDependencies for git deps first); npm consumers are unaffected because `prepare` does not run for published tarballs. The install also aborted **earlier** than that: `@deepseek-ai/dsh-client-locale` was declared as a **non-optional** peer, so npm's automatic peer installation tried to fetch the unpublished `@deepseek-ai/dsh-paths@^0.0.1-rc.1` chain from the public registry and failed with a 404 — every `@deepseek-ai/*` peer is now optional (the host provides them at runtime and the bundle keeps them external), matching how third-party DSH plugins declare theirs.
- **Fix: the live "User location is not supported for the API use" refusal is now recognized, explained and routed around.** agy exits 3 with a `FAILED_PRECONDITION (code 400)` result envelope for this refusal, but the classifier only knew the older issue-#32 wording — so it surfaced as a bare `PROCESS_EXIT`, the sticky account never moved, and every retry hit the same unsupported location (hence the recurring failure). The signature is now matched, the failure carries a dedicated, retryable `ELIGIBILITY` code plus the actionable hint, and the refused account is rotated off the sticky pointer before the error surfaces (no cooldown penalty) — the automatic retry is then served by an account whose own proxy/egress region is supported.
- **Add: rotation now drains the account whose quota expires soonest (use-it-or-lose-it).** Sequential fallback used to advance in pool order, which could leave an account sitting on 60 % of a 5-hour window that resets in 20 minutes — that residual is discarded at the reset, so it was wasted. When the sticky account is drained (hard quota, cooldown, silent timeout) the next account is now the eligible one whose quota window refreshes **soonest** (5-hour window or weekly cap, whichever comes first); ties and accounts with no quota metadata yet keep the previous cyclic order, so a drained slot never bounces back to the primary, and rotation still never cools an account down on its own.
- **Fix: quota exhaustion and silent timeouts now retry onto the next account instead of dead-ending.** A hard server-issued quota / rate-limit refusal was classified as the generic `AGY_ERROR`, which the provider retry policy never retried — the account cooled down and the sticky pointer advanced, but the turn still surfaced a user-visible error while a healthy account sat idle. It now carries a dedicated, retryable `RATE_LIMIT` code, so the automatic retry is served by the next account in the pool. Deterministic `AGY_ERROR`s (bad region, empty request, pool fully cooled) deliberately stay single-shot *(superseded 2026-11-28: a pool that is temporarily out of quota or cooling with a finite reset inside `poolResetWaitMs` now waits for that reset instead of failing; see Unreleased)*. A **silent** timeout (no stdout event at all — unreachable Google or a wedged credential) now rotates the sticky pointer to the next account for the retry *without* a cooldown, so one account's black hole cannot masquerade as "all accounts in cooldown". Finally, `autoFallbackModel` is no longer useless: the hardcoded `gemini-3.5/3.6-flash` list downgraded *within* the exhausted family (all Gemini models share one quota pool), so a drained Google family could never be rescued — it now fails over across families (Gemini ⇄ Claude ⇄ GPT-OSS), which have separate quotas.
- **Fix: Antigravity console and chat toolbar now immediately display the active account when switching or after quota exhaustion.** When an account exhausted its 5h or weekly quota or hit rate limits, the scheduler advanced to the next backup account, but `lastActiveAccountId` was not proactively updated, leaving the console showing an outdated badge or no badge at all. `recordFailure` and `updateAccountQuotas` now proactively advance the active pointer immediately, self-heal client badges away from cooldown/quarantined accounts, clean up pointers when accounts are deleted/disabled/quarantined, and the chat toolbar button now visibly displays the active account alias (`AGY · <alias>`) in real-time. Furthermore, caller-aborted runs (`outcome.aborted`) are exempt from recording rate-limit failures, preventing ghost cooldowns (`"agy run aborted by caller"`) from poisoning pool rotation, and any historical abort cooldowns are automatically purged on startup.
- **Fix & Add: Mermaid diagram rendering with bundled local assets and universal block sniffing.** DSH renders fences with unknown grammar (like `mermaid`) as localized code blocks (labeled "代码块" in Chinese or "Code block" in English) with stripped or non-standard language attributes. Diagram detection now universally scans `.md-code-block` elements, filters known programming languages, and sniffs Mermaid diagrams from the content. Furthermore, `mermaid.min.js` (v11.17.2) is now served directly from the local plugin endpoint (`/plugins/agy-link/mermaid.min.js`), completely eliminating external CDN timeouts, failures, or blocking.
- **Fix: code cards referenced a non-existent font token, so the code font silently fell back to the hardcoded stack.** `ROW_CSS` spelled the DSH code-font token as `--dsw-font-family-code`, but the real token is `--ds-font-family-code` (no `w`). The mistyped name has zero definitions anywhere in DSH, so every `var(--dsw-font-family-code, <fallback>)` resolved to its hardcoded fallback (`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`), which carries no CJK coverage — Chinese text inside agy tool cards rendered in the OS default (SimSun / Microsoft YaHei) instead of the host's configured code font. The three affected selectors are `.agy-tv-card` (whose `font-family` is inherited by the header, copy button and body), `.agy-tv-preview` and `.agy-tv-diff-stat`.
- **Fix: tool-hop continuations no longer re-attach every historical screenshot.** When a continuation carried no new image, the prompt builder fell back to collecting attachments from *all* earlier user turns, so the same 4–5 UI screenshots were re-staged and re-referenced on every step (observed: 61 staged files for 5 unique images in one session). Image forwarding is now watermark-aware (`SessionBinding.sentImageIds`): only attachments the current agy conversation has not seen are staged. Staged files are also keyed by attachment id instead of call index, so a legitimate re-reuse overwrites rather than accumulates.
- **Fix: account / model switches now transfer the prior conversation properly.** A brand-new agy conversation (account switch, model switch, post-compaction re-seed) used to be seeded with only `digestMaxChars` (8K), silently dropping most of a long session. First contact now uses the new `contextTransferMaxChars` budget (default 660K, sized for 1M-token-class models), and the attachments that carry the visual context ride along once via the same image watermark.

### 中文 (Chinese)


- **修复（Windows）：中文工具输出不再乱码（issue #37）。** Windows 管道里的字节使用**子进程的控制台代码页**：中文系统上 agy 捕获到的 pwsh 输出是 CP936（GBK），而插件把整条流按 UTF-8 解码——中文报错于是变成乱码；又因为这段文本正是 agy 写入会话库的内容，损坏不可追回。现在 stdout/stderr 以**原始字节**读取并按**行**用控制台代码页解码（`chcp` 探测 → GBK/Big5/Shift_JIS/EUC-KR/Windows-125x），凡是合法的 UTF-8 行仍按 UTF-8 处理；POSIX 行为逐字节不变（探测直接返回 `utf-8`）。以「行」而非「块」为解码单位，是因为多字节字符可能跨块但绝不会跨换行。
- **修复：`dsh plugin add git+https://…` 安装现在会构建插件（issue #38）。** 仓库里没有提交 `dist/`，而只有 `prepack`——它**不会**在 git 依赖安装时执行，所以市场/git 安装得到的包没有 `dist/`，加载失败。现在新增 `prepare` 脚本，git 安装时会构建（npm/pnpm 会先为 git 依赖安装 devDependencies）；从 npm 安装的用户不受影响，因为 `prepare` 不会对已发布的 tarball 执行。安装其实在更早一步就已经失败：`@deepseek-ai/dsh-client-locale` 曾被声明为**非可选** peer，npm 的自动 peer 安装因此去公共 registry 拉取未发布的 `@deepseek-ai/dsh-paths@^0.0.1-rc.1` 依赖链并报 404 —— 现在所有 `@deepseek-ai/*` peer 都标为 optional（运行时由宿主提供，打包时保持 external），与第三方 DSH 插件的声明方式一致。
- **修复：线上「User location is not supported for the API use」区域拒绝现在被正确识别、解释并绕开。** 该拒绝报文是 agy 以退出码 3 + `FAILED_PRECONDITION (code 400)` 结果信封抛出的，而分类器只认得 issue #32 时期的旧措辞——于是它被当成裸 `PROCESS_EXIT`，粘性账号也不会移动，每次重试都撞同一个不支持的地区，所以你会觉得"总是出现这个问题"。现在该签名已被匹配，失败会带专用且**可重试**的 `ELIGIBILITY` 错误码与可操作提示，同时在错误抛出前把被拒账号从粘性指针上换掉（**不扣冷却**），自动重试就会落到代理/出口地区受支持的账号上。
- **新增：轮换优先使用「快过期」的账号（不用就浪费）。** 顺次兜底此前按号池顺序推进，可能让某账号 5 小时窗口里还剩 60%、20 分钟后就要刷新——这部分余量在刷新时会被直接丢弃，等于白扔。现在当粘性账号耗尽（硬限流 / 冷却 / 静默超时）时，轮换目标改为**额度窗口刷新最近**的可用账号（5 小时窗口与周额度取更早者）；时间相同或尚无额度信息时沿用原有循环顺序，既避免耗尽后回弹到主账号，也保证轮换本身不会给账号扣冷却。
- **修复：额度耗尽与静默超时不再「直接失败」，而是自动重试到下一个账号。** 服务器硬性限流/额度拒绝此前被归为通用 `AGY_ERROR`，而重试策略从不重试该错误码——账号确实进了冷却、粘性指针也确实推进了，但这一轮仍然把错误抛给用户，明明还有健康账号闲着。现在它使用独立的可重试错误码 `RATE_LIMIT`，自动重试即由池中下一个账号接管。确定性的 `AGY_ERROR`（区域不可用、空请求、全池冷却）刻意保持不重试（*2026-11-28 起部分作废：全池因配额/冷却暂时耗尽且 reset 在 `poolResetWaitMs` 内时，改为等到 reset 再选号；见 Unreleased*）。**静默超时**（全程零 stdout 事件——连不上 Google 或凭证卡死）现在会推进粘性指针到下一个账号供重试，且**不给账号扣冷却**，避免单个账号的黑洞被误报成「所有账号都在冷却」。另外 `autoFallbackModel` 不再是废功能：原先硬编码的 `gemini-3.5/3.6-flash` 是**同族内**降级（所有 Gemini 模型共用一个额度池），Google 族耗尽时永远救不回来；现在改为**跨族兜底**（Gemini ⇄ Claude ⇄ GPT-OSS，各自独立额度）。
- **修复：账号额度用尽或切号后，Antigravity 控制台与会话工具栏即时准确展示当前使用账号。** 当首选账号 5 小时/周额度用尽或触发限流冷却时，调度器虽能在内部切到次选账号，但此前 `lastActiveAccountId` 未被主动更新，导致管理控制台的绿色「当前使用」徽标停留在旧账号上或未点亮。现在 `recordFailure` 与 `updateAccountQuotas` 在耗尽时主动推进激活指针，前端直接信赖后端权威计算的当前账号；会话顶栏按钮直接常驻显示当前账号（如 `AGY · g98`），一目了然；同时修复了用户主动中断（Stop / 插话抢占）被误判为限流并给账号扣上“幽灵冷却”（`"agy run aborted by caller"`）的严重缺陷，启动时自动清理历史幽灵冷却。
- **修复与新增：Mermaid 图表离线本地直出与通用代码块识别。** DSH 的 Markdown 渲染管线没有 Mermaid 语法高亮，未识别的围栏会被渲染为“代码块”（英文 "Code block"）且语言标识可能丢失或非标准。探测机制现升级为全覆盖扫描 `.md-code-block`，排除常见编程语言后智能探测图表语法；并将 `mermaid.min.js` (v11.17.2) 随插件本地内置并由插件端口直出（`/plugins/agy-link/mermaid.min.js`），彻底告别外网 CDN 超时、连接挂起或被阻断导致的图表无法渲染问题。
- **修复：代码卡片引用了一个不存在的字体 token，导致代码字体静默回落到硬编码兜底栈。** `ROW_CSS` 里把 DSH 的代码字体 token 写成了 `--dsw-font-family-code`，而真实 token 是 `--ds-font-family-code`（无 `w`）。这个拼错的名称在整个 DSH 代码库里零定义，因此每一处 `var(--dsw-font-family-code, <兜底>)` 都取到硬编码兜底值 `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`——该栈不含中文字形，导致 agy 工具卡片里的中文以系统默认字体（宋体 / 微软雅黑）渲染，而非宿主配置的代码字体。受影响的三个选择器是 `.agy-tv-card`（其 `font-family` 会向下继承到标题栏、复制按钮与正文）、`.agy-tv-preview` 与 `.agy-tv-diff-stat`。
- **修复：工具往返续跑不再重复附加全部历史截图。** 当续跑请求里没有新图片时，提示词组装会回退成收集**全部**历史 user 轮次的附件，于是同样的 4～5 张 UI 截图在每一步都被重新落盘、重新引用（实测一个会话 61 个暂存文件只有 5 份唯一内容）。图片转发现在按水位去重（`SessionBinding.sentImageIds`）：只暂存当前 agy 会话还没见过的附件。暂存文件名也改为按 attachment id 而不是调用序号，合法重用会覆盖而不是堆积。
- **修复：切换账号 / 切换模型后能正确带上此前的对话上下文。** 新建 agy 会话（切账号、切模型、压缩后重播种）此前只用 `digestMaxChars`（8K）做种子摘要，长会话的历史被大量丢掉。首次接入现在使用新的 `contextTransferMaxChars` 预算（默认 660K，面向 1M token 级模型），承载视觉上下文的图片也会通过同一水位机制补发一次。

## 0.4.43 (2026-10-03)

### English

- **Add: native Mermaid diagram rendering in DSH Desktop and Web.** Antigravity models (especially Gemini / Claude) frequently emit ````mermaid```` code blocks to visualize workflows, timelines, and architectures. Because DSH renders code blocks as plain text, diagrams previously showed as raw source text. `dsh-agy-link` now bundles an offline standalone Mermaid.js runtime (served from `/plugins/agy-link/assets/mermaid.min.js`) and mounts an interactive diagram viewer over `.md-code-block` elements:
  - Non-destructive DOM rendering preserving React's original `<pre>` structure to avoid re-render conflicts.
  - Tab switching between "Diagram" and "Code".
  - Interactive SVG zoom controls (Zoom In, Zoom Out, Reset, Fit).
  - Copy SVG source button with visual feedback.
  - Automatic dark/light theme synchronization with DSH's CSS color variables.
- **Add: local image & media display (`file:///`, absolute Windows & WSL paths) with fullscreen Lightbox.** Models generating or referencing local visual assets (e.g. concept art, mockups, artifacts) emit `file:///` URLs or local filesystem paths. Because DSH's markdown renderer rejects non-HTTP URLs (`remoteImageUrl`), images previously rendered as inert text (`<span class="imageAlt">`).
  - Added host endpoint `/plugins/agy-link/media` with security validation, MIME type sniffing, stream piping, and client cache headers, supporting Windows drive paths (`D:/...`), UNC paths, and WSL paths (`/mnt/...`, `/home/...`).
  - Integrated live streaming markdown image rewrite (`![alt](file:///...)` -> `![alt](http://127.0.0.1:${port}/plugins/agy-link/media?path=...)`).
  - Retrospective DOM enhancer inspecting React Fiber props on `<span class="imageAlt">` in historical session turns to recover original file paths and restore image previews retroactively.
  - Enhanced local file links (`a[href^="file://"]`) to image files with thumbnail previews.
  - Fullscreen interactive Lightbox modal with zoom, pan, and "Copy Path" button.
- **Add: interactive user decision & choice adaptation (`ask_question` and Markdown Choices).** Antigravity models actively solicit user decisions and guidance through the `ask_question` tool or structured markdown decision templates (`### 💬 请您拍板` / `请选择`).
  - Extended tool card mirroring for `ask_question` with structured question text, selectable answer badges, and a "Fill into Chat" action button.
  - Extended tool card mirroring for image tools (`generate_image`, `view_file` on images) with inline visual thumbnails and Lightbox triggers.
  - Added markdown choice scanner detecting decision headers and list options, mounting interactive quick-action selection chips that directly fill the selected option text into DSH's chat composer (`[data-composer-input]`).
- **Fix: code cards referenced a non-existent font token, so the code font silently fell back to the hardcoded stack.** `ROW_CSS` spelled the DSH code-font token as `--dsw-font-family-code`, but the real token is `--ds-font-family-code` (no `w`). The mistyped name has zero definitions anywhere in DSH, so every `var(--dsw-font-family-code, <fallback>)` resolved to its hardcoded fallback (`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`), which carries no CJK coverage — Chinese text inside agy tool cards rendered in the OS default (SimSun / Microsoft YaHei) instead of the host's configured code font. The three affected selectors are `.agy-tv-card` (whose `font-family` is inherited by the header, copy button and body), `.agy-tv-preview` and `.agy-tv-diff-stat`.
- **Fix (Windows): auto-detect system proxy from Windows Internet Settings (WinINet) to fix quota refresh and sync timeouts.** On Windows GUI hosts (DSH Desktop / Electron), `process.env` does not inherit terminal `HTTP_PROXY`/`HTTPS_PROXY` variables. Direct requests to Google endpoints (`daily-cloudcode-pa.googleapis.com` / `googleapis.com`) timed out behind GFW, silently dropping quota updates while the frontend showed "额度已刷新". The host now automatically detects system proxy settings from the Windows Registry (`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` `ProxyServer`) and routes all undici fetch calls and child process environments through the proxy.
- **Fix (Windows): Windows Credential Manager multi-account collision / quota draining across pool accounts.** On macOS, each account has an isolated Keychain file (`login.keychain-db`) via `$HOME`. On Windows, `agy.exe` reads credentials via `zalando/go-keyring` (`advapi32!CredRead("gemini:antigravity")`), which accesses Windows Credential Manager globally per logon session and ignores `HOME` / `USERPROFILE`. When secondary pool accounts were spawned, `agy.exe` read the primary account's token from Credential Manager, running secondary turns under the primary account and draining its quota (e.g. `g98` dropping to ~17% while secondary accounts appeared unused). The host now actively synchronizes Windows Credential Manager before each turn with the target account's token, persists any refreshed tokens back to that account's directory upon completion, and restores the primary account upon release.

### 中文 (Chinese)

- **新增：DSH 客户端 / Web 端原生 Mermaid 流程图与图表渲染。** Antigravity 上的 Gemini 与 Claude 模型在梳理架构与方案时经常输出 ````mermaid```` 代码块。DSH 原本仅将其作为普通文本代码块展示，导致图表无法直观查看。`dsh-agy-link` 现内置离线 Mermaid.js 运行时（通过 `/plugins/agy-link/assets/mermaid.min.js` 托管），为所有包含 `mermaid` 代码块的区域挂载交互式图表卡片：
  - 无破坏性 DOM 操作，安全保留 React `<pre>` 节点结构以防重渲染崩溃。
  - "图表" 与 "代码" 标签页一键无缝切换。
  - 交互式缩放控制（放大、缩小、重置比例）。
  - 一键复制 SVG 源码到剪贴板。
  - 自动跟随 DSH 主题色（暗色 / 亮色）切换渲染配色。
- **新增：本地图片与媒体展示（支持 `file:///`、Windows 绝对路径与 WSL 路径）及全屏灯箱。** 模型在生成或引用本地视觉资源（如设计图、原画预览、制品图）时，通常会输出 `file:///` 协议或本地文件系统路径。DSH 内置的 Markdown 渲染器出于安全只接收 HTTP(S) 地址，导致图片回退为静态文本 `<span class="imageAlt">`。
  - 插件后端新增 `/plugins/agy-link/media` 路由，具备安全边界校验、MIME 类型自动推断、流式传输与客户端缓存支持，全面兼容 Windows 盘符路径（`D:/...`）、UNC 路径以及 WSL 环境路径（`/mnt/...`、`/home/...`）。
  - 流式响应实时重写：在模型输出流中即时将 `![alt](file:///...)` 转换为通过本地服务代理的安全可访问 URL。
  - 历史会话无损追溯：前端增强器通过 React Fiber 属性提取历史消息中已失效 `<span class="imageAlt">` 的原始路径，自动补全渲染出真实缩略图，重开历史对话亦可完整查看图片。
  - 本地超链接图片识别：自动识别指向图片的 `file://` 链接并在下方挂载缩略图。
  - 全屏交互式灯箱（Lightbox）：支持双击/按钮放大缩小、拖拽平移以及「复制路径」到剪贴板。
- **新增：用户选择与拍板决策交互适配（`ask_question` 工具卡片与 Markdown 决策选项快捷填入）。** Antigravity 体系下的模型经常调用 `ask_question` 或输出结构化的拍板询问（如 `### 💬 请您拍板：1. 路线 A... 2. 路线 B...`）。
  - 深度适配 `ask_question` 工具卡片：以结构化卡片渲染问题与候选选项，提供候选气泡及「填入输入框」一键操作。
  - 扩展图片类工具卡片预览：`generate_image` 以及针对图片路径调用的 `view_file` 均以大图卡片配合直接查看与灯箱展示。
  - 自动扫描 Markdown 拍板决策区：自动识别「请您拍板 / 请您指示 / 请选择」等段落选项，挂载交互式快捷选项芯片（Chips），点击即可自动填入 DSH 底部聊天输入框，极大提升人机协作效率。
- **修复：代码卡片引用了一个不存在的字体 token，导致代码字体静默回落到硬编码兜底栈。** `ROW_CSS` 里把 DSH 的代码字体 token 写成了 `--dsw-font-family-code`，而真实 token 是 `--ds-font-family-code`（无 `w`）。这个拼错的名称在整个 DSH 代码库里零定义，因此每一处 `var(--dsw-font-family-code, <兜底>)` 都取到硬编码兜底值 `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`——该栈不含中文字形，导致 agy 工具卡片里的中文以系统默认字体（宋体 / 微软雅黑）渲染，而非宿主配置的代码字体。受影响的三个选择器是 `.agy-tv-card`（其 `font-family` 会向下继承到标题栏、复制按钮与正文）、`.agy-tv-preview` 与 `.agy-tv-diff-stat`。
- **修复 (Windows)：自动识别 Windows 系统代理（WinINet），修复点击「刷新/同步」额度静默超时失效。** Windows 桌面版客户端（Electron GUI）启动时，`process.env` 默认不包含终端环境下的 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量。当未在设置里显式填入代理时，直连 Google 额度接口（`daily-cloudcode-pa.googleapis.com` 及 `googleapis.com`）会触发连接超时，后端异常捕获后静默退出，前端虽提示「额度已刷新」但数值永远保持原样。插件现增加自动注册表探针（读取 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`），自适应识别系统代理（如 `127.0.0.1:17891`），并自动注入到 undici 请求与子进程环境变量中。
- **修复 (Windows)：Windows 凭据管理器跨账号撞车，导致池中副账号偷偷消耗主账号（g98）额度。** macOS 下每个账号拥有独立的钥匙串文件（`login.keychain-db`），通过重定向 `$HOME` 即可实现天然隔离；而 Windows 下 `agy.exe` 使用 `zalando/go-keyring`，直接调用 Win32 API `advapi32!CredRead("gemini:antigravity")`。Windows 凭据管理器是全局绑定到当前登录会话的，完全忽略 `HOME` 与 `USERPROFILE`！这导致无论池中调度哪个副账号，`agy.exe` 启动时始终读取系统凭据管理器中残留的主账号 token 执行，造成「用着副账号，消耗的全是主账号额度」（导致用户发现 g98 额度无故跌至十几个点而副账号几乎不动）。插件现针对 Windows 实现动态凭据同步：每次调用前将目标账号 token 瞬时写入 `gemini:antigravity`，调用结束后将最新刷新后的 token 存回该账号目录，并自动恢复主账号原始凭据。


## 0.4.42 (2026-09-30)

### English

- **Fix: provisioned pool keychains are now set to never auto-lock.** A created keychain can lock later (system sleep / lock policy); a locked keychain turns every agy keyring save into an unanswerable password dialog — the keychain password is random and only the plugin knows it, so the user's login password is always rejected. `ensureIsolatedKeychain` now applies never-auto-lock settings on every boot/spawn/login (idempotent), not just at creation.

### 中文 (Chinese)

- **修复：预置的池账号钥匙串现在设置为永不自动锁。** 新建的钥匙串之后可能被系统上锁（系统睡眠/锁定策略）；一旦上锁，agy 的每次 keyring 保存都会弹一个**无法回答**的密码框——钥匙串密码是随机的、只有插件自己知道，用户输登录密码永远不对。`ensureIsolatedKeychain` 现在在每次启动/拉起/登录时都会幂等地套用"永不自动锁"设置，而不仅仅在创建时。

## 0.4.41 (2026-09-30)

### English

- **Fix: the UI Stop button could not kill an offline wedged run.** `killTree` sent a single SIGTERM to the process group; agy's graceful-shutdown path ignores it while the process is wedged in offline dial retries (verified live: the run survived `kill <pid>` and only died on `kill -9`). The runner now escalates to SIGKILL for the whole group 3s after SIGTERM, so Stop always wins.
- **Fix: offline runs spun on "thinking" forever.** The idle watchdog treated stderr chatter as activity — agy logs a dial-retry line to stderr every ~35s when it cannot reach Google, so a run that never emitted one stdout event stayed "active" until the 240m print-timeout. The watchdog is now **stdout-only**; login flows opt back in via the new `stderrKeepalive` run option (a browser login is legitimately stdout-silent for minutes). A timeout with zero stdout events now reports the likely cause: the run cannot reach Google (check proxy/network).
- **Add: global `proxyUrl` config (`DSH_AGY_PROXY_URL` env works too).** GUI hosts don't inherit shell proxy env — the #1 reason plugin runs time out while the same command in a terminal works. An account's dedicated `proxyUrl` wins, then the global config; the effective proxy is injected into every agy spawn (`ALL_PROXY`/`HTTP(S)_PROXY`) and used by the quota / OAuth fetches. `/agy pool` now shows the effective proxy per account.
- **Fix (macOS): recurring "create login keychain" password popup.** Pool accounts run with an isolated HOME, and macOS has **no login keychain inside it** (`security default-keychain` → "A default keychain could not be found"), so agy's keyring save triggered the `system.keychain.create.loginkc` password dialog on every ~hourly token refresh; denying it fell back to the on-disk token (auth kept working — exit status 45/154 in agy logs). The plugin now provisions a throwaway per-account keychain and sets it as the default under that HOME — idempotently at boot, before every spawn and before every login — so keyring writes are silent and truly per-account.
- **Fix: transient network errors no longer flag accounts as "needs re-login".** Both flagging paths were too eager: the run-failure path matched any message containing `/auth/i` (e.g. `oauth2.googleapis.com … i/o timeout` transport noise) and the token-refresh path flagged **any** `token endpoint 400` — including captive-portal / proxy error pages. Both now require an authoritative OAuth state (`invalid_grant` / `invalid_client` / `revoked` / `disabled` / `unauthorized_client`) and transport-shaped failures are exempt — even a genuine AUTH classification is not trusted when the message is transport-shaped. A false flag also **removed the account from pool rotation** (`selectAccount` skips authRequired), so this was silent capacity loss plus a scary badge that the next manual quota refresh would immediately disprove.
- **Add: flagged accounts self-heal in the background.** `markAuthRequired` now stamps `authMarkedAt`; after 10 minutes the background poll includes the flagged account for one token verification — if the stored refresh token still works the flag clears itself (previously this required a manual 刷新额度 click); if it is truly dead the flag is re-stamped. Risk-control exposure: at most one token-endpoint call per 10 minutes per flagged account.
- **Add: "In use" badge in the Antigravity console.** Exactly **one** account card shows the green zap badge: the account of the most recent agy spawn (`lastActiveAccountId`), localized (zh/en/pt-BR/es). The per-family scheduler pointers (`activeAccountIds`) are an internal scheduling detail and can legitimately sit on families that are not running anything — deriving the badge from them lit up two cards at once, which reads as "two accounts in use".
- **Fix: a steer replacement now waits for the run it killed to exit.** A new prompt arriving while a run is live preempts that run and resumes the same agy conversation (`--conversation <id>`); the replacement spawn previously raced the abort, so two agy processes could briefly append to one conversation. The spawn now waits (bounded, 3.5 s) for the aborted run to settle.
## 0.4.40 (2026-09-28)

### English

- **Fix (issue #34): post-tool hops dropped the task text and images.** dsh-llm 0.1.7 promotes tool results to `role: 'tool'` (0.1.x used `role: 'user'` + `source.callId`). `detectContinuation` and the trailing-span extractor only accepted the 0.1.x shape, so every hop after the first tool round-trip lost the mirror continuation, assembled an empty/digest-only prompt (`request carries no user text` or "what should I do next?"), and silently dropped image attachments. Both schemas are now accepted (`message.toolCallId`, `source.callId`, nested `tool-result` blocks); nested tool-result text and images are forwarded.
- **Fix (issue #35): continuation prompts must keep the live task.** `buildDigest` used to let a wall of tool-result text consume the 8K budget and truncate the user's question away. The latest real user turn is now reserved at the head of the digest; the assembled prompt always re-states it whenever the trailing span is tool-results only. A dead loop of "read my own agy logs" with no task can no longer start.
- **Fix (issue #35): aborted runs now persist the agy conversation id.** Binding was only written when `failure === null`, but a tool-cut / caller abort / timeout is exactly the path that used to drop it — so the next hop always started a brand-new agy conversation (`conversationID=""`) with digest-only prompt. The id is now harvested from a live run before steer-preemption and persisted on abort/timeout/process-exit (auth / rate-limit / conversation-rejected still drop the binding).
- **Fix (issue #32): region eligibility refusals get a clear cause.** agy exits 1 with `Eligibility check failed: … not currently available in your location` (e.g. Seoul). This is a Google-side account/region restriction, not a proxy or quota bug. The bridge now classifies it and surfaces an explicit `AGY_ERROR` with guidance instead of a bare `PROCESS_EXIT`.

### 中文 (Chinese)

- **修复：UI 的 Stop 按钮杀不掉离线卡死的 run。** `killTree` 只对进程组发一次 SIGTERM；而 agy 困在离线拨号重试里时会无视 SIGTERM（实测 `kill <pid>` 无效、只有 `kill -9` 能杀掉）。现在 runner 在 SIGTERM 3 秒后对整组升级 SIGKILL，Stop 按钮必定生效。
- **修复：连不上 Google 时 run 永远转圈。** 旧看门狗把 stderr 输出当作活动——agy 连不上 Google 时每 ~35 秒往 stderr 写一条拨号重试日志，于是一个连一条 stdout 事件都没有的 run 一直“活着”，直到 240 分钟的 print-timeout。看门狗现在**只认 stdout**；登录流程通过新的 `stderrKeepalive` 选项继续保活（浏览器登录本来就会长时间没有 stdout）。零 stdout 事件的超时现在会直接说明原因：无法连接 Google（检查代理/网络）。
- **新增：全局 `proxyUrl` 配置（也支持 `DSH_AGY_PROXY_URL` 环境变量）。** GUI 应用不继承 shell 的代理环境变量——这是“终端里没问题、插件里必超时”的头号原因。账号专属 `proxyUrl` 优先，其次全局配置；生效代理会注入每个 agy 进程（`ALL_PROXY`/`HTTP(S)_PROXY`），额度 / OAuth 请求同样走代理。`/agy pool` 现在会显示每个账号的生效代理。
- **修复（macOS）：反复弹出“创建登录钥匙串”密码框。** 池账号使用隔离 HOME，而隔离 HOME 里**没有登录钥匙串**（`security default-keychain` → "A default keychain could not be found"），agy 每次约每小时的 token 续期写入都会触发 `system.keychain.create.loginkc` 密码弹窗；取消后回退磁盘 token（认证不受影响——agy 日志里的 exit status 45/154 即此）。插件现在会为每个池账号预置一个专属的一次性钥匙串并设为该 HOME 的默认——在启动时、每次拉起前、每次登录前幂等执行——钥匙串写入从此静默，且真正做到按账号隔离。
- **修复：瞬时网络错误不再把账号标记为「需重新登录」（误判修复）。** 两条标记路径都过于激进：run 失败路径会匹配任何包含 `/auth/i` 的报错（比如 `oauth2.googleapis.com … i/o timeout` 这种纯传输噪音）；token 刷新路径会把**任何** `token endpoint 400` 都当成认证死亡——包括代理/门户返回的错误页。现在两条路径都要求出现权威的 OAuth 状态（`invalid_grant` / `invalid_client` / `revoked` / `disabled` / `unauthorized_client`），传输型失败一律豁免——即使带 AUTH 分类，只要报错文本是传输形态也不标记。误判的代价不只是吓人的徽标：被标记的账号会被调度器**排除出轮换**，等于静默损失一个账号，直到手动「刷新额度」把它证伪。
- **新增：被标记的账号后台自动复验。** `markAuthRequired` 现在会记录 `authMarkedAt`；10 分钟后后台轮询会把该账号放进来做一次 token 验证——刷新令牌若仍可用，标记自动清除（以前必须手动点「刷新额度」）；若真的失效则重新盖章。风控代价：每个被标记账号至多每 10 分钟一次 token endpoint 调用。
- **新增：控制台「当前使用」标识。** 现在**只会有一张**账号卡片显示绿色 ⚡「当前使用」徽标：最近一次真正拉起 agy 的账号（`lastActiveAccountId`），四种语言（zh/en/pt-BR/es）均已本地化。按模型族的调度指针（`activeAccountIds`）只是内部调度细节，可能停在当前并没有跑任何东西的模型族上——用它做徽标会一次点亮两张卡，看起来像"两个账号在用"。
- **修复：插话（steer）替换进程现在会等被抢占的 run 真正退出。** run 还在跑时来一条新提示词会抢占该 run 并续用同一个 agy 会话（`--conversation <id>`）；此前替换进程与 abort 存在竞争，极端情况下会有两个 agy 进程短暂同时往同一个会话追加。现在拉起前会有界等待（3.5 秒）被抢占的 run 收尾。
## 0.4.40 (2026-09-28)

### 中文 (Chinese)

- **修复 #34：工具往返之后任务文本和图片丢失。** dsh-llm 0.1.7 把工具结果提升为 `role: 'tool'`（0.1.x 是 `role: 'user'` + `source.callId`）。`detectContinuation` 与尾部消息提取只认 0.1.x 形态，于是第一次工具往返之后的每一跳都丢掉镜像续跑，拼出空 prompt 或纯 digest（`request carries no user text`，或 agy 反问「接下来做什么」），图片附件也一并丢失。现在两种 schema 都识别（`message.toolCallId` / `source.callId` / 嵌套 `tool-result`），嵌套工具结果文本与图片会一并转发。
- **修复 #35：续跑提示词必须保住任务。** 旧 `buildDigest` 允许大段工具结果吃掉 8K 预算，把用户的问题截掉。现在最新一条真实用户消息固定保留在 digest 开头；只要尾部只有工具结果，组装出的 prompt 也会重申该任务。「反复读自己日志、没有题目」的死循环不会再出现。
- **修复 #35：aborted 路径也会落库 conversationId。** 旧逻辑只在 `failure === null` 时写 binding，而工具切断 / 调用方中止 / 超时恰恰是最容易丢 id 的路径——下一跳于是每次都开全新 agy 会话（`conversationID=""`）+ 纯 digest。现在会在 steer 抢占前从 live run 收割 id，并在 abort/timeout/process-exit 时落库（auth / 限流 / 会话失效仍会删除 binding）。
- **修复 #32：地区资格拒绝给出明确原因。** agy 以 `Eligibility check failed: … not currently available in your location` 退出（例如首尔）。这是 Google 账号/地区限制，不是代理或额度问题。桥接层现在会识别并给出明确的 `AGY_ERROR` 与指引，而不是裸的 `PROCESS_EXIT`。

## 0.4.39 (2026-09-21)

### English

- **Fix (issue #33): DSH session interrupt during long tools (maven / compile).** An ACTIVE agy tool is silent on stdout for many minutes while it builds. The idle watchdog used the normal `timeoutMs` (default 10 min) and killed the healthy run mid-compile. While any tool step is outstanding the idle budget now rises to the print-mode ceiling (≥ 4 h) and restores to `timeoutMs` when the last tool completes (`RunningProcess.noteActivity`).
- **Fix (issue #33): identical retries no longer preempt a live long tool.** Session ownership is decided after prompt assembly: same prompt + live run → `BUSY` (leave the maven/compile alone); different prompt + live run → steer-preempt; settled run → retry allowed (still honors issue #32).

### 中文 (Chinese)

- **修复 #33：耗时工具（Maven/编译）期间会话被中断。** 工具 ACTIVE 后 agy 在 stdout 上长时间静默是正常的；旧空闲看门狗按 `timeoutMs`（默认 10 分钟）把还在编译的进程杀掉。现在只要存在未完成的工具步骤，空闲预算就抬到 print-mode 上限（≥ 4 小时），工具全部结束后恢复 `timeoutMs`。
- **修复 #33：同 prompt 重试不再抢占正在跑的长任务。** 会话所有权在 prompt 组装之后判定：同 prompt + live run → `BUSY`（不杀 Maven/编译）；不同 prompt + live run → 作为 steer 抢占；已 settle 的请求仍放行重试（兼容 #32）。

## 0.4.38 (2026-09-21)

### English

- **Fix (issue #32): "Duplicate request ignored" dead-end after a failed turn.** The in-flight debounce used a 10-second time wall keyed only on identical prompt text, and never cleared when a run settled. DSH auto-retries after a fast agy failure; that retry was rejected as `BUSY`, so every subsequent turn looked like "model unreachable" even with quota at 100% and a healthy proxy. Debounce now rejects only while a live (unsettled) run owns the session, or during a tight pre-spawn double-submit race. Settled runs (success / error / abort) never block a retry. A stream that itself preempts a live run always proceeds.

### 中文 (Chinese)

- **修复 #32：失败后重试被「Duplicate request ignored」卡死。** 旧的防抖只按「同 prompt + 10 秒」拦截，且请求结束后不清理。agy 快速失败后 DSH 会自动重试，结果被当成 BUSY 拒掉，后续每一轮都看起来像「模型不可访问」（额度 100%、代理正常也会中招）。现在只有会话上仍存在未结束的 live run，或 spawn 前极短窗口内的真双击，才会拒绝；已 settle 的请求（成功/失败/中止）一律放行重试；由本请求抢占 live run 的新回合一定放行。

## 0.4.37 (2026-09-18)

### English

- **Fix: ordinary `run_code` calls lost the code card.** The keyed `tool.call.toolview` registration for `run_code` **replaces** the host's built-in code row (a keyed slot is a takeover, not an addition), so every non-mirror Code Mode program was rendered by the plugin's fallback wrapper instead of DSH's code card. That wrapper used three classes — `agy-tv-header`, `agy-tv-badge`, `agy-tv-pre` — that carry **no CSS rule at all** in this package or in the host, so the icon, title and copy affordance disappeared and the body rendered as unstyled block text; the program was also silently truncated to 400 characters.
  - Non-mirror programs now render through a new `AgyCodeToolView` that reuses the mirror card's own styled vocabulary (`agy-tv-row`, `agy-tv-leading`, `agy-tv-title`, `agy-tv-sep`, `agy-tv-summary`, `agy-tv-card`, `agy-tv-card-content`, `agy-tv-copy-btn`): tool icon, localized title, `description` (or first program line) as the summary, click-to-expand full program, and a copy button.
  - Mirror wrappers are unaffected: they still delegate to `AgyMirrorToolView`, and the classification is byte-for-byte unchanged.
  - Added `code.title` / `code.inspect` / `code.copy` / `code.copied` to all four locale dictionaries, and declared `locale: NS` on the `run_code` registration so the standard `t` seat resolves them.

### 中文 (Chinese)

- **修复：普通 `run_code` 调用丢失代码卡片。** `run_code` 的 keyed `tool.call.toolview` 注册是**接管**而非叠加，因此每一次非镜像的 Code Mode 程序都落到插件的兜底包装上，而该包装用的 `agy-tv-header` / `agy-tv-badge` / `agy-tv-pre` 三个类在本包与宿主中**都没有任何 CSS 规则**——图标、标题与复制入口消失，正文变成无样式块级文本，程序还被静默截断到 400 字。
  - 非镜像程序改由新的 `AgyCodeToolView` 渲染，复用镜像卡片自身的样式词汇：工具图标、本地化标题、`description`（或程序首行）摘要、点击展开全文、复制按钮。
  - 镜像包装不受影响：仍委托 `AgyMirrorToolView`，分类结果逐字节不变。
  - 四份词典补齐 `code.title` / `code.inspect` / `code.copy` / `code.copied`，并在 `run_code` 注册上声明 `locale: NS`，让标准 `t` 座位解析这些键。

## 0.4.36 (2026-09-18)

### English

- **Fix (issue #30): Windows quota panel empty.** `readSystemKeychainToken()` had no win32 branch; primary credentials live in Windows Credential Manager (`gemini:antigravity`), not a disk token file. Added a PowerShell `CredRead` reader (same zero-dep pattern as macOS `security` / Linux `secret-tool`).
- **Fix: thinking blank after a reply finishes.** The client no longer rewrites React-managed `thinkBody` DOM (that wiped thought text on post-turn re-render). Styling is CSS-only; auto-expand uses the host disclosure control when prose is present.

### 中文 (Chinese)

- **修复 #30：** Windows 额度读取 — 从 Credential Manager 读 `gemini:antigravity`。
- **修复：思考结束后变空** — 不再改写宿主 React 的 thinkBody；仅 CSS + 非破坏性展开。

## 0.4.35 (2026-09-18)

### English

- **Reasoning UI: only show thinking when there is real content.** Empty `[agy thinking turn · N thinking tokens]` chips no longer spam tool-heavy turns. When agy stores only `toolAction`/`toolSummary` (common), those become the visible thought line (e.g. `Searching the web — Search Wo Tianyu profile`). Full CoT prose still renders when present in the conversation DB.

### 中文 (Chinese)

- **思考 UI：** 无正文时不再刷 token 横幅；工具步骤优先展示 `toolAction`/`toolSummary` 作为意图说明；完整思维链仍按 DB 正文展示。

## 0.4.34 (2026-09-18)

### English

- **UI: cleaner tool cards in Code Mode.** When DSH registers `agy_tool`, the bridge now emits native tool-call blocks instead of `run_code` wrappers. Code Mode titles use a human preview (`$ ls · run_command`) instead of `replay agy tool step N`. A `run_code` toolview renders Antigravity cards when the program is still a mirror wrapper.
- **UI: less thinking spam.** Banner-only `[agy thinking turn · N tokens]` chips (no prose) emit at most once per run; turns that extract thought prose still show full reasoning.

### 中文 (Chinese)

- **界面：** Code Mode 下工具卡片更干净；有 prose 的思考仍完整展示，无正文的 token 横幅每轮最多一条。

## 0.4.33 (2026-09-18)

### English

- **Fix: thinking / tool-args invisible for pool accounts.** agy conversation SQLite DBs for isolated accounts live under `~/.dsh/agy-accounts/<id>/.gemini/antigravity-cli/conversations`, not system `~/.gemini`. The reader now searches the run's account home, `GEMINI_CLI_HOME`, system home, and pool account dirs.
- **Fix: `/agy status` could hang the command UI.** Auth probe is now bounded (8s) so command results always return (issue #29 symptom).

### 中文 (Chinese)

- **修复：号池隔离账号看不到思维链/工具参数** — 会话库在账号自己的 HOME 下，读取时会搜索账号目录。
- **修复：`/agy status` 可能挂起导致命令无输出** — 探测加 8s 超时。

## 0.4.32 (2026-09-17)

### English

- **Fix: agy Active Workspace falls back to C-drive scratch (issue #26).**
  - agy ignores process `cwd` for workspace activation; the resolved DSH/session workspace root is now always passed via `--add-dir` (in addition to media staging dirs).
- **Fix: `/agy <subcommand>` treated as plain chat (issue #27).**
  - Registered `input.hint` on the `/agy` command so DSH's composer intercepts `/agy workspace`, `/agy status`, etc. instead of silently falling back to a prompt.
- **Feature (via PR #25): stream full model thoughts** from agy SQLite (protobuf field 20.3) as native reasoning blocks.

### 中文 (Chinese)

- **修复：agy 无 Active Workspace、落到 C 盘 scratch（#26）** — 工作区根目录现在会通过 `--add-dir` 传入。
- **修复：`/agy` 子命令被当普通对话（#27）** — 补上 `input.hint` 声明。
- **特性（PR #25）：** 从 agy SQLite 提取并流式展示完整思维链。

## 0.4.31 (2026-09-17)

### English

- **UI & UX: Align thinking process and tool invocation view with native DeepSeek Harness (DSH) styling.**
  - **Native SVG Icons & Hover Transition (`src/client/toolview.ts` & `src/client/reasoning.ts`)**: Integrated native DSH icons (`IconChevronDownOutline14`, `IconApiOutline14`, `IconCodeOutline16`, `IconEditOutline16`, `IconBrowseOutline16`, `IconSearchOutline16`, `IconCopyOutline16`, `IconCheckOutline14`). Hovering over a row smoothly transitions the leading icon into a downward chevron (`chevronHover`, opacity 0 -> 1), reproducing official DSH micro-interactions.
  - **Tool Row & Card Restyling (`src/client/toolview.ts`)**: Replaced custom boxed badges with native 24px borderless inline rows featuring official running sweep animation (`data-state="run"`). Expanded card includes an interactive header with Cwd, command/path, and a one-click copy button with temporary checkmark feedback.
  - **Scrollable Long Content (`src/client/toolview.ts`)**: Added scrollable bounds (`max-height: 260px` / `280px` with thin scrollbars) for terminal stdout, file edits/diffs, and file viewing, preventing long output from overwhelming the chat stream.
  - **Reasoning Process Presentation (`src/client/reasoning.ts`)**: Adheres to official DSH default collapsed state. Implemented scrollable container (`max-height: 360px`) with slim scrollbars for expanded reasoning thoughts and styled turn metadata into clean tags (`.agy-thought-banner`).

### 中文 (Chinese)

- **界面与交互：深度对齐官方 DeepSeek Harness (DSH) 默认思维链与工具调用展示样式。**
  - **原生 SVG 图标与鼠标悬停动效（`src/client/toolview.ts` 与 `src/client/reasoning.ts`）**：集成官方原生工具图标（`IconChevronDownOutline14`、`IconApiOutline14`、`IconCodeOutline16`、`IconEditOutline16`、`IconBrowseOutline16`、`IconSearchOutline16`、`IconCopyOutline16`、`IconCheckOutline14`）。鼠标悬浮整行时，小图标平滑过渡显示为下拉箭头图标（`chevronHover`，opacity 0 → 1），高度还原官方原生微动效。
  - **工具行与卡片设计还原（`src/client/toolview.ts`）**：移除冗余徽章药丸，还原原生 24px 无边框轻量内联行与运行态扫光动画（`data-state="run"`）；展开卡片包含 Cwd、命令/路径头部与交互式「复制」按钮（带「已复制」反馈与自动复原）。
  - **超长内容滚动浏览（`src/client/toolview.ts`）**：针对终端输出、文件查看与 Diff 代码块增加最大高度限制（`max-height: 260px` / `280px`）与微型细滚动条，避免超长内容撑乱对话流。
  - **思维链正文呈现（`src/client/reasoning.ts`）**：遵循官方默认折叠规范；为展开后的思考过程增加独立滚动浏览区域（`max-height: 360px`）与细滚动条，并将轮次思考元数据美化为轻量圆角标签（`.agy-thought-banner`）。

## 0.4.30 (2026-09-15)

### English

- **Feature: Extract and stream model thoughts/reasoning from agy database.**
  - **Protobuf Field 20.3 Extraction (`src/host/agy-db.ts`)**: Decodes full model Chain-of-Thought (thoughts) from agy SQLite conversation databases (`steps` table, step_type `14`/`15` agent_response) via a deterministic varint protobuf scanner with sub-millisecond execution and zero external dependencies.
  - **Live Streaming Reasoning Card (`src/host/mapper.ts` & `src/host/adapter.ts`)**: Injects resolved thoughts into native DSH reasoning blocks (`reasoning: true`), presenting the structured template `[agy thinking turn · {N} thinking tokens]\n\n{thoughtBody}` for model thinking turns. Supports both eager leading reasoning blocks and deferred trailing blocks without breaking tool spans or text fragments.
  - **Client-Side Auto-Expansion (`src/client/reasoning.ts`)**: Auto-expands reasoning blocks when thoughts prose is present, while strictly respecting manual user collapse actions via DOM attribute tracking.
  - **Run Traceability (`src/host/recording.ts`)**: Persists extracted thought text in `AgyRunRecording` for full lifecycle traceability and replay.

### 中文 (Chinese)

- **特性：从 agy 数据库提取并流式展示完整思维链（Reasoning/Thinking）。**
  - **Protobuf Field 20.3 确定性解码（`src/host/agy-db.ts`）**：针对 agy 会话 SQLite 库（`steps` 表，step_type `14`/`15` agent_response），通过原生 Varint Protobuf 扫描器高性能提取模型完整思考正文（Field 20 -> Sub-field 3），亚毫秒级解析且无额外依赖。
  - **原生 Reasoning 卡片流式呈现（`src/host/mapper.ts` 与 `src/host/adapter.ts`）**：将提取到的思考内容流式推送至 DSH 原生推理卡片（`reasoning: true`），格式化呈现 `[agy thinking turn · *** thinking tokens]\n\n{思维链正文}`；支持前置流式输出与延迟解析补发，与工具步骤及正文片段无缝衔接。
  - **客户端智能展开（`src/client/reasoning.ts`）**：检测到思维链正文时自动展开 Reasoning 卡片，并通过 DOM 属性标记保证用户手动折叠行为不被覆盖。
  - **会话持久化与回放（`src/host/recording.ts`）**：在 `AgyRunRecording` 中记录思维链内容，保障全生命周期可追溯与回放。

## 0.4.29 (2026-09-15)

### English

- **Hotfix: client blank page / `cannot get property "locale" without inject` (issue #24).**
  - 0.4.28 removed `locale` from the client `export inject` list while still reading `ctx.locale`. Cordis treats every inject entry as a hard dependency and throws on undeclared service access, so the web client failed to load.
  - Restored `inject = ['slots', 'locale']`, use `ctx.locale` directly, and mark `@deepseek-ai/dsh-client-locale` as a required peer (shipped with `dsh-web-app`).

### 中文 (Chinese)

- **热修：0.4.28 客户端白屏 / `cannot get property "locale" without inject`（#24）。**
  - 0.4.28 把 `locale` 从 client `inject` 里拿掉却仍访问 `ctx.locale`；Cordis 对未声明服务的属性访问会直接抛错。
  - 恢复 `inject = ['slots', 'locale']`，直接使用 `ctx.locale`，并将 `@deepseek-ai/dsh-client-locale` 标回必选 peer。

## 0.4.28 (2026-09-15)

### English

- **Fix: Long prompts no longer hit Windows `spawn ENAMETOOLONG` (issues #14 / #11).**
  - When assembled argv would exceed a 24KB budget, the bridge drops `-p <prompt>` and feeds the prompt via `--input-format stream-json` on stdin (`{"event":"user","message":{"role":"user","content":...}}`), verified against live agy 1.2.x.
- **Fix: No flashing CMD consoles on Windows GUI hosts (issue #13).**
  - `openBrowser` and pool `open-terminal` / `add` `execFile('cmd.exe', …)` now pass `windowsHide: true`.
- **Fix: Dropped keyword-driven Recovery-boundary prompt injection** (from PR #20). Missing-file guidance stays in `/agy status` only.
- **Fix: Harden agy conversation DB reads.** Conversation ids are whitelist-validated before path join (path-traversal guard).
- **i18n: `@deepseek-ai/dsh-client-locale` is an optional peer.** Older DSH hosts install cleanly; the client falls back to Chinese strings when `ctx.locale` is absent.
- **CI: fork PR workflow approval documented** in `AGENTS.md` (maintainers approve `action_required` runs).
- **Fix: Windows conhost flash from agy itself (issue #23).**
  - Every agy spawn now defaults `AGY_CLI_DISABLE_AUTO_UPDATE=1` and `AGY_CLI_INTERACTIVE_HEADLESS=1` (present in the official binary; breaks the `--bg-updater` child chain that creates visible conhost even under `windowsHide`). Operator-set values win.
  - Boot-time `agy --version` + catalog probe is deferred 4s (unref'd); catalog still refreshes lazily on first model list / turn.

### 中文 (Chinese)

- **修复：长 prompt 在 Windows 上触发 `spawn ENAMETOOLONG`（#14 / #11）。**
  - argv 预算超过 24KB 时改为 `--input-format stream-json` 经 stdin 传入 prompt，协议已在本机 agy 1.2.x 验证。
- **修复：Windows GUI 下 CMD 窗口闪烁（#13）** — 相关 `execFile` 增加 `windowsHide: true`。
- **修复：移除关键词驱动的 Recovery boundary prompt 注入**；missing_file 指引仅保留在 `/agy status`。
- **加固：** agy 会话库 conversation id 白名单校验，防路径穿越。
- **i18n：** locale peer 改为可选，旧宿主可安装；无 `ctx.locale` 时回退中文。
- **CI：** 在 `AGENTS.md` 记录 fork PR 需维护者批准 workflow。
- **修复：Windows 上 agy 自身拉起可见 conhost（#23）。** 所有 agy spawn 默认注入 `AGY_CLI_DISABLE_AUTO_UPDATE=1` 与 `AGY_CLI_INTERACTIVE_HEADLESS=1`（阻断 `--bg-updater`）；启动探测延迟 4s。

### English

- **Feature: Native `agy_tool` Tool Card UI for DSH >= 0.1.5.**
  - **Root cause (verified against DSH 0.1.5-rc.2)**: The browser conversation UI (`@deepseek-ai/dsh-client-ui-tool`) hardcodes card rendering by wire tool name through a lookup table (`TOOL_VARIANTS`: `bash`/`pwsh`→terminal, `write`/`edit`→diff, `read`/`grep`/`glob`→read/search, etc.), and never consults `presentCall`/`presentResult`. The bridge's internal `agy_tool` had no entry, causing every mirrored tool step (`run_command`, `write_to_file`, `replace_file_content`, `view_file`, `grep_search`, ...) to regress to a generic "agy_tool" raw JSON text row.
  - **Fix**: Registered a keyed `tool.call.toolview` extension slot for `agy_tool`, rendering native cards (`terminal`, `diff`, `read`, `search`, `list`, `delete`, `generic`) directly from mirror arguments in pure React with DSH theme CSS variables.
- **Fix: Restore Full Tool Arguments & Real Line Diffs via Agy DB (`replace_file_content` / `write_to_file`).**
  - **Root cause**: agy CLI's `filterToolParameters` strips large arguments (`CodeContent`, `TargetContent`, `ReplacementContent`) from `stream-json`, leaving only metadata like `TargetFile`. Diff cards could not show old vs new line contents.
  - **Fix**:
    - `src/host/agy-db.ts`: Sub-millisecond deterministic protobuf parser directly extracts `tool_name` and full arguments JSON from the agy SQLite conversation database (`~/.gemini/antigravity-cli/conversations/<id>.db`), copying `-wal` and `-shm` sidecars to guarantee WAL commit visibility.
    - `src/host/adapter.ts`: Dynamically resolves `activeConvId` and step index (`parseInt(ev.stepKey, 10)`), pre-resolving full tool args. Incorporates `getGitHeadContent` for `write_to_file` to diff against committed git HEAD on full-file writes.
    - Fixed `readFullToolArgs` cache to reload SQLite DB when newly generated steps are queried, plus added 50ms WAL flush retry.
- **Fix: Tool Span Cutting on Completion When Output Is Omitted in Stream-JSON.**
  - **Root cause**: In `agy stream-json`, file modification tools (`replace_file_content`, `write_to_file`) emit `state: "DONE"` without an `output` field in `tool_info`. `mapper.ts` previously checked `ev.tool.output !== undefined || ev.tool.error !== undefined`, dropping the completion event and causing the tool card to be skipped entirely (falling through to assistant text).
  - **Fix**: Updated `EventMapper` to recognize `ev.state === 'DONE' || ev.state === 'ERROR'`, cutting the span and emitting native `agy_tool` cards even when `output` is omitted. Ensured `toolInfo.error` is populated on `state: 'ERROR'`.
- **UI: Default Collapsed State, Content Previews, Badges, and Semantic Diff Styling.**
  - **Default Collapsed**: Tool cards now default to collapsed state (`useToggle(false)`), keeping the conversation stream neat and compact.
  - **Content Preview**: Collapsed cards display a concise one-line preview in the header (e.g. `± demo/old.txt` for edits, `+ demo/old.txt` for writes, first line of terminal output, search queries).
  - **Header Badges**: Added card kind badge (`[diff]`, `[terminal]`, etc.) and wire tool name badge (`[replace_file_content]`, `[run_command]`, etc.) beside the title.
  - **Body Output Caption**: Added an uppercase **输出** (OUTPUT) label caption above the output content in the expanded card body.
  - **Line Diff Styling**: Line diffs format relative paths (`Edit demo/old.txt`), bold red deletion markers (`-`) on red background, and bold green addition markers (`+`) on green background.
  - **Reliable Toggle**: Replaced raw `useState` setter with `makeToggle(setValue)` to ensure infinite multi-click collapse/expand reliability.
- **Test Suite**: 22 new unit tests across `test/toolview.test.ts`, `test/agy-db.test.ts`, and `test/mapper.test.ts`. 173/173 tests passing.

---

### 中文 (Chinese)

- **新特性：适配 DSH >= 0.1.5 的 `agy_tool` 原生工具卡片 UI**
  - **根因分析（针对 DSH 0.1.5-rc.2 前端验证）**：DSH 浏览器对话界面（`@deepseek-ai/dsh-client-ui-tool`）通过硬编码变体表（`TOOL_VARIANTS`）按 wire tool name 渲染卡片，且未消费 `presentCall`/`presentResult`。桥接内部镜像工具 `agy_tool` 未在表中，导致所有工具调用（`run_command`、`write_to_file`、`replace_file_content`、`view_file`、`grep_search` 等）均退化为带有原始 JSON 参数的通用文本行。
  - **修复方案**：为 `agy_tool` 注册专有的 keyed `tool.call.toolview` 扩展槽，直接基于镜像参数渲染高仿生的原生卡片（终端 `terminal`、代码对比 `diff`、阅读 `read`、搜索 `search`、列出目录 `list`、删除 `delete`、通用 `generic`），完全使用原生 React 与 DSH 主题 CSS 变量实现。
- **修复：通过 Agy 会话数据库恢复完整工具参数与真实代码 Diff（`replace_file_content` / `write_to_file`）**
  - **根因分析**：`agy` CLI 在输出 `stream-json` 时通过 `filterToolParameters` 过滤掉了大参数字段（`CodeContent`、`TargetContent`、`ReplacementContent` 等），导致前端 Diff 卡片仅能拿到 `TargetFile`，无法展示旧行与新行的代码变更。
  - **修复方案**：
    - `src/host/agy-db.ts`：实现确定性亚毫秒级 Protobuf 解析器，直接从本地 SQLite 会话库（`~/.gemini/antigravity-cli/conversations/<id>.db`）精准提取完整 JSON 参数，并拷贝 `-wal` 和 `-shm` 侧车文件以保证 WAL 提交完全可见。
    - `src/host/adapter.ts`：动态获取 `activeConvId` 与真实的步骤索引（`parseInt(ev.stepKey, 10)`），提前异步解析全量参数；并在 `write_to_file` 时结合 `getGitHeadContent` 读取已提交的 Git HEAD 内容进行整文件 Diff 比对。
    - 修复 `readFullToolArgs` 缓存：当查询会话后续新增的步骤时重新读取数据库，并加入 50ms WAL 刷盘重试容错。
- **修复：解决 stream-json 中工具完成无 output 时卡片截断丢失问题**
  - **根因分析**：在 `agy stream-json` 中，文件修改与写入工具（`replace_file_content`、`write_to_file`）在 `state: "DONE"` 时 `tool_info` 不输出 `output` 字段。原 `mapper.ts` 检查 `output !== undefined` 导致该完成事件被丢弃，卡片从未触发截断派发，直接滑入了后续助手正文。
  - **修复方案**：更新 `EventMapper` 完成判断，支持 `state === 'DONE' || state === 'ERROR'`，确保无输出工具亦能正常截断并生成原生工具卡片。
- **界面优化：默认折叠状态、单行内容预览、卡片双徽章与高亮 Diff 呈现**
  - **默认折叠**：工具卡片默认初始为折叠状态（`useToggle(false)`），保持对话流整洁紧凑，点击卡片头部即可展开查看输出。
  - **单行内容预览**：折叠状态下在头部展示单行内容摘要（如 Diff 显示 `± demo/old.txt` 或 `+ demo/old.txt`，终端显示首行输出，只读显示文件路径等）。
  - **双标签徽章**：卡片头部展示卡片类型徽章（如 `[diff]`、`[terminal]`）与工具原始名（如 `[replace_file_content]`、`[run_command]`）。
  - **正文输出标题**：卡片正文区域增设大写 **输出**（OUTPUT）标签标题。
  - **Diff 高亮呈现**：标题展示相对工作区路径（`Edit demo/old.txt`），删除行带有加粗红底 `-`，新增行带有加粗绿底 `+`。
  - **展开/折叠防死锁**：修复 `useToggle` 在无参调用时触发 `setState(undefined)` 导致折叠后无法再次展开的缺陷，封装为纯函数 `makeToggle` 保证多轮点击稳定翻转。
- **测试套件**：新增 22 个单元测试用例，涵盖 `test/toolview.test.ts`、`test/agy-db.test.ts` 与 `test/mapper.test.ts`，173 个测试全部通过。

---

## 0.4.27 (2026-09-11)

- **Fixed: Windows binary discovery misses the official Google installer path (Issue #7).**
  - `resolveAgyBin()` now probes `%LOCALAPPDATA%\agy\bin\agy.exe` (plus `.cmd`/`.bat` siblings and the WinGet Links shim), so installs via `irm https://antigravity.google/cli/install.ps1 | iex` no longer raise `AGY_NOT_INSTALLED` when PATH has not propagated to the GUI process.
- **Fixed: Quota unavailable on Linux (Issue #8).**
  - Added `readLinuxSecretToken()`: the primary account's OAuth credential is now read from the FreeDesktop Secret Service (GNOME Keyring / KDE Wallet) via `secret-tool`, with a python3-dbus fallback — the same `service="gemini" / username="antigravity"` go-keyring slot agy writes on Linux.
  - `QuotaService.readSystemKeychainToken()` now dispatches per platform (darwin → Keychain, linux → Secret Service), restoring quota refresh on Linux where no on-disk token file exists.
  - Shared go-keyring payload parsing (raw or `go-keyring-base64:` prefixed JSON) extracted into `parseGoKeyringPayload`.

## 0.4.26 (2026-09-07)

- **Added: Support for `gemini-3.8-flash` in Fallback Models Catalog (Issue #6).**
  - **Root cause**: `DEFAULT_FALLBACK_MODELS` defined in `src/common/types.ts` had not been synced with Google's latest model line-up, stopping at `gemini-3.7-flash`. When DSH booted or ran offline prior to dynamic `agy models` discovery, `gemini-3.8-flash` was missing from the model picker.
  - **Fix**: Added `{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'] }` to `DEFAULT_FALLBACK_MODELS`.
- **Fixed: Client Bundle `process is not defined` (PR #5 / realguan).**
  - In `tsdown.config.ts`, marked `react-dom` and `react/jsx-runtime` as external dependencies for client bundling (`platform: "browser"`), preventing development React runtime from being inlined into `dist/client.js` and eliminating browser `ReferenceError: process is not defined`.
- **Hardened: Test Suite Stability & Debounce Timing on macOS.**
  - Relaxed duplicate submission debounce window in `AgyAdapter` to 10,000ms with automatic size-capped map pruning, and adjusted test thresholds to account for cold Node subprocess spawning latency on macOS. All 151 unit tests passing.

## 0.4.25 (2026-09-04)

- **Fixed: Plugin Startup Blocker on DSH >= 0.1.1-rc.x / 0.1.2-rc.1 (`missing export 'CallId'`, issue #4).**
  - **Root cause**: Newer `@deepseek-ai/dsh-llm` versions (e.g. `0.1.2-alpha.1` ~ `0.1.2-rc.1`) renamed `CallId` to `ToolCallId`. A named import `import { CallId } from '@deepseek-ai/dsh-llm'` caused Node ESM static resolution to fail at startup with `The requested module '@deepseek-ai/dsh-llm' does not provide an export named 'CallId'`, surfacing as a plugin load failure on DSH Desktop 2.0.5 and CLI.
  - **Fix**: Replaced named import with a namespace fallback resolution `toToolCallId = dshLlm.ToolCallId ?? dshLlm.CallId ?? identity`. This avoids missing named export evaluation errors and ensures seamless backwards and forwards compatibility across all DSH host versions.
  - **Ecosystem & Test Hardening**: Upgraded development dependencies to `@deepseek-ai/dsh-*@0.1.2-rc.1`. Configured `--test-concurrency=1` in test runner to prevent mock environment variable collisions across concurrent subprocess tests, achieving 100% pass rate across all 151 unit tests. Verified live startup with DSH 0.1.2-rc.1 and `dsh-lark-link`.

## 0.4.24 (2026-08-28)

- **Fixed: Antigravity Models Missing From Picker When Logged In (已登录/显示余量但模型列表不显示 — issue #1).**
  - **Decoupled Adapter Registration from Synchronous Binary Discovery**: `registerAdapter` now executes regardless of initial `bin()` probe results (using resilient fallback model catalog), ensuring the Antigravity provider is never dropped during startup even if CLI path resolution is deferred.
  - **Expanded macOS / Linux GUI App Path Discovery**: extended `resolveAgyBin` search candidates to include `~/.bun/bin`, `~/.cargo/bin`, `~/.local/share/pnpm`, `~/Library/pnpm`, `~/.yarn/bin`, `~/.npm-global/bin`, NVM (`~/.nvm/versions/node/*/bin`), FNM, Volta, ASDF shims, Linuxbrew, etc., fixing GUI desktop apps starting with minimal default system PATH.
  - **Account-Aware Model Discovery & Environment Isolation**: model discovery now inherits current active/primary account isolated environment and proxy settings, falling back across ready pool accounts if default system HOME is unauthenticated.
  - **Defensive Model & Effort Sanitization**: defensive catalog cleaning against empty IDs, blank names, empty reasoning effort arrays, and out-of-bounds `defaultEffort` to strictly satisfy DSH host validation and prevent fail-all provider group drops (`INVALID_CATALOG` / `INVALID_MODEL_*`).
  - **Cross-Platform & Unit Tests**: added defensive catalog normalization and explicit binary path resolution tests across test suites.

## 0.4.23 (2026-08-27)

- **Enhanced: Antigravity Tool Mirroring with Native Git +/- Diff Cards & Full Tool Vocabulary.**
  - **Tool Vocabulary & Parameter Mapping**: mapped agy's official editing tool `replace_file_content` (`TargetFile`, `TargetContent`, `ReplacementContent`, `Description`, `Instruction`) and write tool `write_to_file` (`TargetFile`, `CodeContent`, `Overwrite`, `Description`) to DSH native `DiffCallView` / `DiffResultView` cards.
  - **Git Head Base Line Diffing**: added cross-platform `getGitHeadContent` to retrieve committed file content for full-file writes (`write_to_file`), allowing DSH to render line-by-line git `+`/`-` additions and deletions rather than treating existing modified files as blank new files.
  - **Expanded Tool Support**: mapped `view_file` (with `AbsolutePath`/`StartLine` line location navigation), `grep_search`, `find_by_name`, `ask_question`, `read_url_content`, and `generate_image` onto their respective native/generic tool cards with descriptive titles.
  - **Cross-Platform Hardened**: path normalization with forward-slash compatibility across Windows/macOS/Linux, `windowsHide: true`, strict subprocess timeout, and safe error fallback.

## 0.4.22 (2026-08-27)

- **Fixed: `registration.adapter.prepareCall is not a function` on new DSH hosts (本轮运行失败 UNKNOWN).**
  - **Field report**: after upgrading the DSH host (manjh's source checkout), every turn failed immediately with `registration.adapter.prepareCall is not a function` — category UNKNOWN in the GUI, no reply at all.
  - **Root cause (interface drift)**: dsh-llm >= 0.1.1-rc.2 added `LlmAdapter.prepareCall(provider, model, signal)` and `LlmRuntime.prepareCall()` now calls `registration.adapter.prepareCall(...)` **unconditionally** (both the prepared-call path and the direct `adapterStream` path). The plugin's devDependency pinned `@deepseek-ai/dsh-llm ^0.1.0-rc.6` (base class without `prepareCall`); when the plugin's adapter class resolved an older dsh-llm copy than the host runtime, `registration.adapter.prepareCall` was `undefined` and every turn threw a bare TypeError.
  - **Fix**: `AgyAdapter` now implements `prepareCall` explicitly, returning `{ model: await this.resolveModel(...), stream: options => this.stream(options) }` — the exact one-generation capability-bound handle the new runtime expects (same shape as the base default, but present regardless of which dsh-llm copy the plugin resolves). Backward compatible: runtimes < 0.1.1-rc.2 never call it. The method is declared structurally (no `override` / new-type import) so the plugin keeps typechecking against dsh-llm `^0.1.0-rc.6` and the repo's `npm ci` peer resolution stays intact; the runtime contract matches the 0.1.1-rc.2 `PreparedAdapterCall` shape.
  - Regression test pins the contract end-to-end: `prepareCall` returns resolved model metadata (id/provider/defaultMaxTokens) plus a stream that runs a full fake turn.

## 0.4.21 (2026-08-27)

- **Fixed: Silent `agy exited with code 1` Hid the Real Cause (发送消息无回复、只见 exit 1).**
  - **Field report**: a user session log showed every turn failing with the bare message `agy exited with code 1` (code PROCESS_EXIT, empty stderr, zero tokens) — each attempt ran ~7–10s, failed once, retried once, failed again, and the UI never surfaced WHY (no reply text at all).
  - **Root cause of the blindness (verified live against agy 1.1.22)**: agy reports its failure as a `result` envelope on **stdout** (`{"event":"result",...,"status":"ERROR","error":"<human-readable reason>"}`) and exits 1 with EMPTY stderr — e.g. an invalid model/effort pairing fails instantly with `--model gemini-3.7-flash requires --effort (available: low, medium, high)`. The adapter's non-zero-exit branch dropped that envelope entirely: rate-limit-shaped errors were still classified (the classifier already read `lastResultError`), but any OTHER failure degraded to the bare exit-code line with no cause.
  - **Fix**: the PROCESS_EXIT failure message now prefers the stdout envelope's error text (falling back to the stderr tail). Same error code and retry policy; users finally see agy's own reason, e.g. `agy exited with code 1: upstream request failed while generating` or `…: --model gemini-3.7-flash requires --effort (available: low, medium, high)`.
  - **Diagnostics unaffected**: `/agy doctor` (`~/.dsh/agy-link/diagnostics/doctor-*.md`) still carries the full redacted raw stdout tail for deeper incidents.
  - Regression test pins the exact silent-failure shape (stdout envelope + exit 1 + empty stderr) via a new `exit-error` fake-agy mode.

## 0.4.20 (2026-08-27)

- **Fixed: Primary Account Quota Fetched With a STALE Token (主账号刷新/同步拿的值不对).**
  - **Root cause (verified live)**: on macOS, agy >= 1.1.15 keeps its CURRENT credential in the Keychain; the on-disk `antigravity-oauth-token` was a stale leftover from a PREVIOUS account's login. `getStoredToken` read the disk file FIRST and only fell back to the Keychain — so every 刷新/同步 used the old account's (still-valid) token and displayed ITS quota under the current login's name (observed: agy authenticated as q98… while the disk file still held elegantmanco's token; UI showed the wrong account's 5h/weekly numbers).
  - **Keychain-first token resolution**: for the primary / system-HOME account the Keychain credential now WINS over the on-disk file (disk remains the fallback for older agy builds and non-mac systems). Isolated pool accounts are pinned by test to never touch the shared Keychain. Verified end-to-end against live Google endpoints: the primary's token identity and quota now match the actual agy login (5h 91% / weekly 31% instead of the stale account's numbers).
  - **Token-anchored identity on manual refresh**: `refreshAccountQuota(force=true)` additionally calls the OAuth userinfo endpoint once per explicit user click and re-labels the slot to the token's TRUE owner (`resetAccountIdentity`), so an external `agy logout` + re-login self-heals in one click even when logs disagree.
  - **Log detection hardened**: `detectEmailFromAgyLogs` returns the LAST match per file (append-ordered logs → newest login wins), fixing first-match returning a superseded account.
  - **Risk posture preserved**: background polls (force=false) still NEVER call userinfo — zero extra network on the automatic path (pinned by a regression test).

## 0.4.19 (2026-08-26)

- **Fixed: Antigravity Models Missing From the Model Picker (登录成功、额度正常但模型列表为空 — issue #1).**
  - **Root cause**: when `agy models` lists a bare Gemini base alongside its effort variants (the agy 1.1.13 output shape, e.g. `gemini-3.7-flash` + `gemini-3.7-flash-medium`), `foldEfforts` emitted the base id TWICE — once as the folded base entry and once as a verbatim row. DSH's `llm.listModels` contract throws `INVALID_CATALOG` on any duplicate model id, and the host's model-catalog builder then drops the ENTIRE Antigravity provider group from the picker — so login and quota panels looked perfectly healthy while no Antigravity model could be selected.
  - **Fix (three layers)**: (1) `foldEfforts` now absorbs the bare base into its folded entry instead of duplicating it; (2) `parseModelsOutput` dedupes repeated raw slugs (first occurrence wins); (3) `AgyAdapter.listModels` dedupes ids as a final guard, so even a user-configured `fallbackModels` list containing repeats can never nuke the whole group.
  - Regression tests pin both bare-base-plus-variants shapes and the duplicate-slug parse, plus an adapter-level uniqueness guard test.
  - **Observability**: when the adapter-level guard drops duplicate ids it now logs which ids were removed (`model catalog contained duplicate ids [...]`) so field instances surface in DSH server logs instead of being silently masked. When reporting picker issues, attach the `/agy doctor` report (`~/.dsh/agy-link/diagnostics/doctor-*.md`) and the raw `agy models` output.

## 0.4.18 (2026-08-25)

- **Quota Fallback Never Clobbers Good Data (5h=100%/weekly-missing 根因).**
  - **What happened**: `retrieveUserQuotaSummary` transiently failed (proxy blip) while `fetchAvailableModels` still answered; the per-model fallback then OVERWROTE the stored family entry with a single-window partial shape — weeklyFraction vanished and the 5h row received wrong-window numbers (observed 5h=100%, reset a week out, weekly `—`, while the live API actually reported 5h 84% / weekly 47%).
  - **`mergeFallbackFamilyQuota`**: last-known-good complete family data now always wins over partial fallback; the fallback only fills families with no usable previous entry (first-ever refresh). Verified live: both endpoints answer correctly and a successful summary refresh fully restores the display.
  - Added `scripts/diag-quota.mts` one-shot endpoint probe for future incidents.

## 0.4.17 (2026-08-25)

- **Ghost-Cooldown & Quota-Display Fix (额度显示 0% 根因).**
  - **What happened**: the UI showed 5h quota as 0% while `agy` reported 98% — the parsed quota data was CORRECT all along, but (a) any active local cooldown forced the 5h bar to render 0%, and (b) the loose rate-limit classifier kept creating ghost cooldowns: it scanned the ENTIRE stdout (model prose mentioning "rate limit"/"quota", hash fragments containing "429") and matched bare keywords, so an unrelated tool/permission error froze a healthy account out of rotation with a 15-minute+ cooldown (captured real reason: `rate limit reached: declaring permissions: cortex tool write_to_file … invalid tool call error`).
  - **Hard vs soft classification**: new `looksLikeHardRateLimit` (RESOURCE_EXHAUSTED / code·status·HTTP 429 / too many requests / individual quota reached / quota exceeded·reached·exhausted / rate limit exceeded·reached·hit) is the ONLY pattern allowed to put an account into cooldown; soft signals (model overloaded / high traffic) still shape the error message but never cool accounts.
  - **Scan scope narrowed**: error classification reads stderr + the result envelope's error field only — stdout (event JSON + model prose) no longer participates.
  - **Honest quota bars**: a local cooldown no longer overwrites the server-reported fraction with 0%; it now appends a `· 本地冷却中` note next to the reset time instead.
  - Regression tests pin the exact incident text (cortex tool permission error) as a non-rate-limit fixture.

## 0.4.16 (2026-08-24)

- **External Re-Login Sync (换号自动/手动同步).**
  - **Root cause fixed**: after `agy logout` + re-login as a DIFFERENT account, the pool slot kept the old account's email, cooldowns, quotas and `auth_required` quarantine — and poll gating (0.4.15) then skipped the flagged slot forever, freezing the UI on the stale account.
  - **`resetAccountIdentity`**: detecting a changed email (from local CLI logs, zero network) now resets all identity-bound state (cooldowns / quotas / auth quarantine) while keeping slot config — the new account starts clean instead of inheriting the old one's restrictions.
  - **Zero-network reconciliation before poll gating**: the background poller pre-checks flagged slots via local log scan, so an external re-login self-heals within one poll cycle (≤15 min) without any extra request to Google. Manual click is instant.
  - **Auth self-heal on success**: a successful authenticated quota fetch clears a stale `auth_required` flag (the old token's invalid_grant no longer condemns the new login).
  - **Manual refresh upgrades**: the 刷新 button now also re-reads the model catalog (one `agy models` spawn per explicit click only — new subscription tier may expose different models), and every account card gains a 同步 button for single-account refresh.
  - **Primary slot always re-bootstrapped (real root cause of "UI stuck on old account")**: the primary slot was only created for an EMPTY pool, so once deleted it never came back while other accounts remained — the system-HOME login (e.g. after `agy logout` + re-login) had no slot to attach to and the UI kept showing an isolated account as 主账号. The slot is now recreated at the front on every load; deleting it no longer promotes an isolated account to primary. Disable the slot instead of deleting if unwanted.

## 0.4.15 (2026-08-24)

- **Quota Polling Risk-Exposure Minimization (root-cause follow-up).**
  - **Poll Interval 5min → 15min (configurable)**: New `quotaPollIntervalMs` config (env `DSH_AGY_QUOTA_POLL_INTERVAL_MS`, clamped to >= 60s) cuts background `v1internal` polling volume by 3x — the poller was the last remaining high-frequency network surface after the CLI-level hardening.
  - **Restricted-Account Poll Gating**: Automatic polling now skips disabled, auth-quarantined (`invalid_grant`) and 429-cooldown accounts (`shouldPollAccount`), so the poller never keeps probing Google endpoints for accounts already known to be limited. Manual UI force-refresh still refreshes everything.
  - **Userinfo Endpoint Called Only When Email Unknown**: The primary account previously hit the OAuth userinfo endpoint on every poll cycle just to detect account switching; that detection now rides the local log scan (`detectEmailFromAgyLogs`, zero network), eliminating one network call per cycle.

## 0.4.14 (2026-08-24)

- **Hardened 429 Rate Limit Cooldown & Circuit Breaker (Anti-Risk Control).**
  - **Accurate Reset Duration Parsing**: Added `parseResetDurationMs` to accurately extract server reset countdowns from strings like `"Resets in 21m25s"`, `"Resets in 2h26m6s"`, `"Resets in 45s"`, or verbose duration phrases.
  - **Safety Cooldown Buffer**: Account failures on 429 now automatically apply the parsed reset duration + a 10s safety buffer (or a 15-minute minimum backoff), preventing accounts from re-triggering rate limiters at the exact millisecond of reset.
  - **Non-Retryable 429 Classification**: Identified 429 / quota exhaustion errors from stderr / stdout and classified them as non-retryable `Err.AGY_ERROR` instead of `Err.PROCESS_EXIT`, stopping DSH from executing automatic rapid retries on exhausted accounts.
- **Organic Spacing Jitter, In-Flight Debounce & Burst Protection.**
  - **Human-like Timing Jitter**: Added randomized timing jitter (`+100ms ~ 400ms`) on top of the 500ms single-account throttle to produce natural non-periodic traffic distributions that evade automated queue detection.
  - **In-Flight Session Debounce**: Rejects identical prompt submissions within a 3-second window while an existing request is active (`Err.BUSY`), preventing frontend repeat loops and double-clicks from hammering the backend.
  - **Sliding-Window Rate Limiter**: Added configurable `rateLimitPerMinute` protection across all sessions to prevent runaway `/goal` autonomous loops from draining daily quotas.
- **Account Health Quarantine & Self-Healing.**
  - **Invalid Grant Quarantine**: Automatically detects `invalid_grant` / revoked OAuth tokens during refresh and flags the account as `auth_required`, immediately taking it out of pool selection and alerting the user in UI.
  - **Visual Health Dashboard**: Added red alert badges (`需重新登录`) and health indicators on account cards.
  - **Automatic Fallback Model**: Supports `autoFallbackModel` to smoothly route requests to available lower-tier models when high-tier models are exhausted.
- **System Hygiene & Telemetry Minimization.**
  - **Telemetry Opt-out**: Injected telemetry suppression flags (`DO_NOT_TRACK`, `DISABLE_TELEMETRY`) into child process environments to reduce unnecessary background event tracking to Google `cclog`.
  - **Automated Old Log Purge**: Added `sweepOldLogs` on plugin boot to automatically sweep CLI log files older than 7 days across system and isolated account directories.

## 0.4.13 (2026-08-21)

- **Fixed Multimodal Image Attachment Staging & Direct Disk Fallback.**
  - **Dynamic Attachment Service Lookup**: Fixed Cordis proxy boundary issue where `(ctx as any).attachments` evaluated to `undefined` when not statically declared in `inject`; now resolves via `ctx.get('attachments')`.
  - **Local Storage Direct Disk Fallback**: Added direct fallback to read from DSH's local content-addressed storage (`~/.dsh/attachments/v1/objects/<prefix>/<id>`), guaranteeing 100% reliable image byte extraction even if service bindings are uninitialized.
  - **Explicit Vision Tool Directives**: Enhanced prompt staging lines to explicitly reference the `view_file` tool and absolute file path (`[image attached: "..." staged at ... Inspect it using the view_file tool with AbsolutePath: "..."]`), ensuring `agy` proactively inspects attached images even when the user sends an image without accompanying text.

## 0.4.12 (2026-08-21)

- **Adaptive Tool Dispatch for Both Standard / Native Mode and Code Mode.**
  - Dynamically inspects `options.tools` on each model stream call.
  - In **Code Mode** (`run_code` present in tools list): emits `run_code` program wrapping `tools['agy_tool'](...)` to conform to code-mode dispatch rules.
  - In **Standard / Native Mode** (`agy_tool` / normal tools present): emits `agy_tool` directly with structured cursor arguments, eliminating `unknown tool "run_code"` and `unknown tool "agy_tool"` errors across all preset modes.
- **Fixed Primary Account Stale Token & Quota Sync on macOS Keychain.**
  - `agy` 1.1.15+ on macOS persists active login credentials via `go-keyring` in the macOS Keychain (`service: "gemini"`, `account: "antigravity"`), leaving stale files in `~/.gemini/antigravity-cli/antigravity-oauth-token` when users switch accounts outside DSH.
  - Added `readMacKeychainToken` to decode active `go-keyring-base64` credentials directly from macOS Keychain for the primary/system account.
  - Live quota & user profile (`fetchUserInfo`) now always read the active Keychain token, immediately detecting account switches and syncing the correct email and quotas.
- **Auto-Invalidate Conversation Binding on Model Switch.**
  - Switching models in the same DSH session now automatically drops the old agy `conversationId` binding, ensuring the prompt immediately executes with the new model without being locked to old agy conversation state.

## 0.4.11 (2026-08-21)

- **Fixed `Error: unknown tool "agy_tool": only run_code is callable directly` in DSH Code Mode.**
  - Restored the `run_code` wrapper dispatch (`WRAPPER_TOOL_NAME` + `buildMirrorRunCode`) for span cuts.
  - Under DSH's default Code Mode (`agent-presets: default: code`), model-direct tool calls are collapsed unless addressed to `run_code`. Wrapping the mirror invocation in `run_code` allows internal sub-dispatch to `agy_tool` to replay recorded events without being blocked by DSH's dispatch guard.

## 0.4.10 (2026-08-21)

- **Fixed `Error: unknown tool "run_code"` loop (Root Cause).**
  - Standard DSH agents and WebUI run direct tool dispatch without Code Mode runner (`run_code`). Emitting span cuts addressed to `run_code` triggered `ToolNotFoundError: unknown tool "run_code"` and trapped agy in an infinite error loop.
  - Span cuts now directly emit `agy_tool` tool-call blocks, which execute instantly and render native tool cards (Terminal, Diff, Read, Search).
- **Emphasized System Proxy & TUN Mode Requirements in README.**
  - Added prominent warnings and configuration instructions for system proxy, TUN mode, and environment variables (`HTTPS_PROXY`) required for Google connectivity in restricted regions.

## 0.4.9 (2026-08-20)

- **Theme-Adaptive System & High-Contrast Typography.**
  - Dynamic adaptation to DSH light and dark themes (`body[data-ds-dark-theme]` / `[data-theme="dark"]` / system preferences) across all UI elements (Settings section, header status badge `AGY (n)`, and modal console dialog).
  - High-contrast text & palette tuning: replaced hardcoded dark backgrounds and pale/white text with responsive semantic tokens, ensuring crystal clear legibility in light mode without washed-out or invisible text.
  - Redesigned quota bars, status pills, submodel breakdown rows, buttons, segment toggles, OAuth dialogs, and alert banners with theme-adaptive contrast.

## 0.4.8 (2026-08-20)

- **Pure SVG UI icon system (zero emojis).** Replaced tacky unicode emojis across the UI (trash can, star, plus, refresh, globe, mail, zap, alert, chevrons, close buttons) with clean, crisp, Lucide-style vector SVG icons for a professional developer experience.
- **Accurate quota window display & weekly lockout aggregation.**
  - Quota bars and breakdown rows now display clear window badges (`5h 滚动` / `周限额`) and time countdowns (`↻ 15:46 (4h36m)`).
  - Fixed family quota aggregation: bottleneck model selection now correctly binds the family `resetTime` to the bottleneck model with the lowest `remainingFraction` (and picks the furthest reset on tie), ensuring 7-day weekly rate limits are faithfully preserved and displayed.


- **Mid-turn steer preemption.** DSH claims a steered ("插话") message at the next step boundary and opens a NEW stream() call; the previous run's agy process used to stay alive and keep appending to the SAME conversation concurrently. The adapter now tracks the in-flight run per session and aborts it before starting the steered run (auxiliary calls neither preempt nor get tracked).
- **UI simplification.** Sidebar bottom-left shortcut removed (the console modal now lives on the header `AGY (n)` badge); quota rows are percent-first — brand logo + bar + `85%` + `↻ 14:44 · 3h12m` — with language-neutral `5h`/`7d` window badges and all Chinese status words (`充足/紧张/适中/未知`) dropped.

## 0.4.6 (2026-08-20)

- **Fixed premature context compaction (root cause).** agy's `result` envelope reports CONVERSATION-CUMULATIVE usage (input 3.8M / cacheRead 72M in the wild), while `step_update` usage is per-call (true current context). DSH's token meter treats the last sample as context occupancy, so forwarding the cumulative envelope exploded pressure past the 80%-of-1M threshold within a few turns and fired constant compactions. The mapper now reports the last per-call step sample (tracked on the shared run recording, span-safe); falls back to the envelope only when no step carried usage.
- **Quota windows + model logos in the UI.** Per-family bars now carry official Gemini / Claude / OpenAI brand SVG marks, a 5小时额度/周额度 window badge (inferred from reset distance), and a live reset countdown; per-model breakdown rows stay available on expand. Removed the verbose mechanism-explainer block.
- **Unified browser login everywhere.** `/agy auth` now runs the same PKCE + loopback-callback flow as the pool's add-account (new `PoolAuthFlow.beginPrimary()` writing agy-format tokens into the real HOME); the QR/code-paste-first copy is gone from README and command help. Primary flows never touch staging cleanup.
- **README refresh.** Install/login instructions match the browser flow; new References section (CLIProxyAPI, opencode-antigravity-auth, OmniRoute, pi-mono).

## 0.4.5 (2026-08-20)

- **Fixed Quota Display (Root Cause).**
  - agy ≥ 1.1.15 writes the token file in a NESTED shape (`{"token": {...}, "auth_method": "consumer"}` with ISO-8601 string expiry); the old flat parser read the nested `token` object as the access token string, producing `Authorization: Bearer [object Object]` → every quota fetch failed 401 → the UI permanently showed a fake `100% 充足`.
  - `normalizeStoredToken` now handles nested + flat shapes, ISO/epoch-second/epoch-ms expiries, and rejects non-string access tokens.
  - Token refresh now works out of the box via the public Antigravity client credentials (env-overridable with `AGY_CLIENT_ID`/`AGY_CLIENT_SECRET`), and quota fetch walks the verified 4-endpoint fallback order (daily → prod → daily-sandbox → autopush).
  - All Node-side Google calls now go through `src/host/net.ts` (undici's own fetch + EnvHttpProxyAgent): Node's built-in fetch ignores `HTTP(S)_PROXY`, and mixing an external undici dispatcher into it throws `UND_ERR_INVALID_ARG` — both silently failed every call behind a proxy. Per-account `proxyUrl` wins over env.
  - The client renders an explicit grey `— 未知` state when no quota data exists instead of a fake 100%.
  - Background quota refresh every 5 minutes (token-file reads only — no agy spawns, no Keychain prompts).
- **Rebuilt Add-Account OAuth (Root Cause).**
  - The old flow scraped a login URL out of `agy -p ping` print mode; agy ≥ 1.1.15 never prints one when logged out, so the probe timed out after 20s and the route STILL returned `ok:true` — the UI claimed "浏览器已调起" while no browser ever opened, leaving a stuck `auth.phase='ok'` and orphaned `staging_*` dirs.
  - New self-owned flow (`src/host/oauth.ts` + `src/host/pool-auth.ts`): PKCE + public Antigravity client credentials + loopback callback listener on `http://localhost:51121/oauth-callback` (the redirect registered for the Antigravity client), browser opened server-side. The authorization code is captured automatically — no manual pasting; paste of a bare code or the full callback URL remains as fallback.
  - Tokens are written in agy's own on-disk format into the account's isolated HOME, so the official agy binary is immediately signed in for that account; email is resolved via userinfo and quota refreshed on commit.
  - Failures now return `ok:false` with the real reason; staging dirs are cleaned on failure/cancel, and stale `staging_*` dirs are swept at boot.
- **Fixed "cannot add a second account".** The server holds the `done` auth status for 30s so pollers can observe it; reopening the add-account panel inside that window replayed the previous success toast and closed the panel instantly. The client now only reacts to `done`/`failed` for a flow actually started from the current panel session.
- **Cross-Platform Hardening.**
  - Windows account isolation actually works now: `isolatedHomeEnv()` sets `USERPROFILE`/`HOMEDRIVE`/`HOMEPATH` alongside `HOME` — Node (libuv) and Go ignore `$HOME` on Windows, so secondary accounts previously shared the real user profile there. Applied to the adapter, the auth probe, and the terminal-login routes.
  - Windows browser open no longer breaks on the OAuth URL's `&` query separators (pre-quoted `cmd /d /s /c start "" "url"` with verbatim arguments).
  - Quota `User-Agent` now reflects the real platform/arch instead of a hardcoded `darwin/arm64` fingerprint.
  - Token file writes are mode-0600 on POSIX and safely skipped on Windows.
- **Fixed Settings Flicker (Residual).**
  - v0.4.3 removed the per-poll re-render; the remaining flash came from the settings modal unmounting the section on close — every reopen rendered a misleading amber "待认证" empty state until the first poll landed. A module-level status cache now seeds the first render instantly.
  - Removed the 2s pulse animation on status dots (static dots; color still conveys state) and added a fixed-height skeleton for the first-ever load.

## 0.4.3 (2026-08-20)

- **Eliminated macOS Keychain Prompts ("Antigravity Safe Storage").**
  - Removed periodic `agy models` process spawns from the high-frequency `/plugins/agy-link/status` endpoint.
  - The status endpoint now serves instantaneous cached state in 0ms, preventing macOS Gatekeeper / Security daemon from triggering keychain dialogs or access errors in background sessions.
- **Fixed UI Flickering & Re-render Thrashing.**
  - Implemented payload hash/equality checks before setting state in the React hook, completely eliminating re-render flashing during polling.
  - Cleaned up duplicated definitions in the client bundle.
- **Fixed Quota Percentage Display.**
  - Properly unified remaining quota percentage rendering for Gemini, Claude, and GPT-OSS families across all active and primary accounts (showing `100% 充足` / live percentages or cooldown time).

## 0.4.2 (2026-08-20)

- **Remaining Quota Quantitative Display & Clean Progress Meters.**
  - Every account card now displays explicit, quantitative remaining quota meters (percentages and progress bars) for all three model families: Gemini (`✨`), Claude (`🧠`), and GPT-OSS (`⚡`).
  - Active and healthy accounts display 100% capacity (or live fractional quota returned from Google CloudCode backend) with emerald green progress bars; accounts in cooldown display 0% with real-time countdown badges (`Xs 冷却`).
- **Eliminated False Premature Account Additions & Browser OAuth.**
  - Staging account slot isolation: new accounts are created in temporary staging directories and only committed to `pool.json` when authorization code verification actually succeeds (`code === 0`). Cancelling or failing auth cleans up staging files with zero ghost accounts left behind.
  - Automatic system browser launch (`open <url>` on macOS, `start` on Windows, `xdg-open` on Linux) when initiating account addition, plus a direct one-click fallback link in the UI.
- **Drastic WebUI Simplification & Modern Redesign.**
  - Clean, high-contrast, linear-style UI: removed all noisy explanatory paragraphs, repetitive buttons, and cluttered text disclaimers.
  - Compact account cards with essential actions (`设为主用`, `⚙️ 代理`, `🗑️ 移除`).
  - Sleek segmented pill controls for pool scheduling mode (`顺次耗尽` / `轮询均衡`), permission mode (`plan` / `accept-edits` / `skip`), and reasoning effort (`auto` / `low` / `medium` / `high`).

## 0.4.1 (2026-08-20)

- **Context Optimization & Compaction Lifecycle Sync (ADR-013).**
  - **Uniform 1M Context Window**: `resolveModel` uniformly advertises 1,048,576 (1M) context window across all Antigravity models (Gemini, Claude via Antigravity, GPT-OSS). Prevents DSH from prematurely firing context compaction requests due to agy's cumulative tool token reporting.
  - **Compaction-Aware Session Rebinding**: When DSH compacts history or clears session messages (detected by `messages.length < binding.lastMessageCount`), the adapter automatically releases the stale `conversationId` binding and seeds a fresh, clean agy session with the compacted summary digest, eliminating infinite compaction loops.
  - **Pure Transparent Message Pass-Through**: Multi-turn continuations in active bound sessions pass only the trailing user prompt + `--conversation <id>`, leaving conversation state management and tool chaning to Antigravity's native engine.
  - **Multimodal Support Fix**: Declared `inputModalities: ['text', 'image']` across all Antigravity models in `listModels` and `resolveModel`, enabling native drag-and-drop / paste image support in DSH.
  - **Unified One-Click macOS Terminal Login**: Streamlined account addition to native macOS Terminal auth with real Gmail extraction and visual health indicators.

## 0.4.0 (2026-08-20)

- **Multi-Account Pool & Process-Level Profile Isolation.**
  - Account pool management under `~/.dsh/agy-accounts/` with physical process-level environment isolation (`HOME=~/.dsh/agy-accounts/<id>/`).
  - Primary account rides system `HOME` to reuse Mac OS Keychain credentials without duplicate login.
  - Multi-profile Google OAuth flow: dynamic state machine per account, drop hardcoded OAuth credentials, secure in-memory and isolated disk storage.
  - Per-account proxy configuration (`ALL_PROXY` / `HTTPS_PROXY`) preventing IP correlation across accounts.
- **Sticky Sequential Drain (按模型家族顺次耗尽).**
  - Fine-grained rate limit tracking scoped to model family (`google`, `anthropic`, `openai`). Exhausting Claude quota will not penalize Gemini requests.
  - Transparent in-flight failover: upon encountering `429` / `RESOURCE_EXHAUSTED`, the active turn immediately and seamlessly switches to the next healthy account.
  - Automatic cooldown calculation with tiered backoff and reset time detection.
- **Real-Time Quota Progress Bars & Silent Degradation.**
  - Real-time token consumption and quota percentage tracking for all pooled accounts.
  - Quota statistics surface directly to DSH WebUI with visual progress bars and bottleneck indicators.
  - Graceful silent degradation: token polling failures fall back smoothly without interrupting ongoing runs.
- **DSH In-GUI Management & Slash Commands.**
  - New slash commands: `/agy pool`, `/agy add-account`, `/agy switch`, and `/agy quota`.
  - Rich WebUI status card with account list, quota meters, proxy badges, and fast switcher.

## 0.3.6 (2026-08-20)

- **Comprehensive Google OAuth login state machine & reliable QR rendering.**
  - Fixed broken QR image rendering by generating inline base64 data URLs directly in the `/status` payload (`auth.qrDataUrl`).
  - Added direct one-click authorization link (`👉 点击在浏览器中打开 Google 授权页面`) so users can open the consent URL in their browser tab with proxy support.
  - Implemented explicit state machine lifecycle: `signed-out` -> `pending` (URL & QR active) -> `submitting` (exchanging authorization code) -> `ok` (connected & refreshed) / `failed` (actionable error & restart).
  - Added `/plugins/agy-link/auth-cancel` endpoint and in-GUI Cancel / Restart buttons.
- **Fixed non-Gemini model execution (Claude Sonnet / Claude Opus / GPT-OSS).**
  - The agy CLI rejects the `--effort` flag for Claude and GPT-OSS models (`--effort is not supported for model ...`). The adapter now automatically strips `--effort` when calling non-Gemini models.
  - Added automatic model slug alias resolution: `claude-opus-4-6` and `claude-opus` resolve to `claude-opus-4-6-thinking`; `gpt-oss-120b` resolves to `gpt-oss-120b-medium`.
  - Updated `DEFAULT_FALLBACK_MODELS` to match live agy 1.1.15 slugs.


- **Sliding activity watchdog for long-running tasks.** Replaced the static
  wall-clock timeout with an activity-based idle watchdog: the timer rearms
  on every chunk of stdout/stderr activity. Long-running tasks (e.g. multi-step
  refactors, extensive test suites, deep searches) can now run indefinitely as
  long as the process is actively working, while deadlocked/silent processes
  are still cleanly terminated after `timeoutMs` of complete inactivity.
  The agy CLI `--print-timeout` is given a generous ceiling (4h) to avoid
  premature termination of active print sessions.

## 0.3.4 (2026-08-19)

- **Tool activity moved out of the thinking panel into the reply body.**
  User feedback on 0.2.8: tool annotations hidden inside the DSH thinking
  fold were invisible and felt wrong. agy tools now render as visible
  `🔧 [agy tool: name] args -> output` lines in the message body (they
  cannot become native DSH tool cards: a finish:tool-calls would make the
  DSH agent try to execute tools it does not own — agy runs its own closed
  tool loop). The thinking panel keeps only what is genuinely thinking
  signal: `[agy thinking turn · N thinking tokens]` turn annotations
  (agy print mode never streams thinking text) and terminal error notes.

## 0.2.8 (2026-08-19)

- **Fix: real agy 1.1.15 stream-json parsing.** The parser only understood
  flat, hypothesized event shapes; the live CLI nests every step payload
  under a `step_update` envelope and uses a different vocabulary
  (`agent_response` + `text_delta` fragments, `tool` with `tool_name` /
  `tool_info` with `parameters` / `output` / `error`). As a result thinking
  and tool activity were silently dropped and only the final result text
  survived. Both shapes are now parsed (legacy aliases kept).
- **New: visible thinking turns + tool activity.** agy does not stream
  thinking text in print mode (only `thinking_tokens` usage), so each
  thinking-only `agent_response` turn surfaces as an annotated reasoning
  block (`[agy thinking turn · N thinking tokens]`), tool calls render as
  `[agy tool: name] args -> output` reasoning annotations, and failed tools
  render `[agy tool error: name] message`.
- **Fix: `result.status=ERROR` with a usable response** (e.g. a tool timed
  out mid-run) no longer discards the answer — the response streams, the
  error is annotated, the turn finishes normally. A bare envelope error
  now maps to a precise `AGY_ERROR` finish instead of INVALID_OUTPUT.
- **Fix: `agy models` deadlock — stdin pipe never closed.** agy reads stdin
  when it is a pipe and waits for EOF; every non-auth spawn kept the pipe
  open, so model discovery silently timed out and the catalog always fell
  back to the bundled list. Stdin now closes right after spawn (auth probes
  keep it open).
- **Fix: auth phase was always `idle`** until someone ran `/agy auth`, so
  the settings page claimed "needs Google login" for signed-in users.
  Status surfaces now lazily probe the real login state via `agy models`
  (60s cache) and report `ok` / `signed-out` truthfully.
- **Fix: `/plugins/agy-link/*` routes never registered on dsh web** (settings
  page stuck on `binary: not found / auth: unknown / models: 0`). Routes are
  now registered through a reactive `ctx.inject(['webServer'])` sub-fiber,
  so they attach whenever the service appears instead of racing it. The
  settings page also renders an honest "endpoint unreachable" state instead
  of misleading placeholders when the route is missing.
- **Removed: sidebar footer AGY button** (user request). Login (QR +
  authorization code) and mode/effort quick controls moved to Settings →
  Antigravity; the conversation header `AGY` pill stays.
- Tests: real-1.1.15 fixture modes (`real`, `real-error`, `real-fail`) and
  parser/mapper/adapter coverage for the nested format (73 tests).

## 0.2.7 (2026-08-19)

- Visible agy status in DSH: conversation header `AGY` pill, Settings → Antigravity status page, and sidebar footer label.
- Workspace auto-binding: agy now runs in the DSH session's `cwd` when `workspaceRoot` is not configured.
- New `/agy workspace [path]` command and `DSH_AGY_WORKSPACE_ROOT` env.
- README language switcher at the top (中文 / English).

## 0.2.2 (2026-08-19)

- README: dedicated Prerequisites section (DSH, Node >= 24, the agy CLI with Google's official install guide link, first-run login, subscription note), a "how it works" intro paragraph, and an honest "what it cannot do" list in both languages - onboarding now covers first-time users.
## 0.2.1 (2026-08-19)

- Cross-platform hardening (Linux / macOS / Windows):
  - binary discovery is platform-aware: agy / agy.exe / .cmd / .bat across
    PATH, ~/.local/bin, /usr/local/bin, /opt/homebrew/bin,
    %LOCALAPPDATA%\Programs, and the npm shim dir; a real executable is
    always preferred over a cmd shim
  - Windows .cmd/.bat shims spawn through cmd.exe with cross-spawn-style
    argument quoting (unit-tested)
  - tree-kill uses taskkill /T /F on Windows (Unix process groups do not
    exist there); detached sessions are POSIX-only so no console window
    flashes on Windows
  - CRLF stdout is normalized (trailing \r stripped per line)
  - the MCP bridge script path resolves via fileURLToPath (URL.pathname
    would yield /C:/... on Windows and break the spawn)
- 5 new cross-platform tests (56 total).

## 0.2.0 (2026-08-19)

- Multimodal (path-based): DSH image attachments are staged to a local media
  directory (config `mediaDir`, TTL sweep `mediaTtlMs`, caps `mediaMaxBytes` /
  `mediaMaxImages`) and referenced by absolute path in the agy prompt with
  `--add-dir` - agy views them with its own tools. Env: `DSH_AGY_MEDIA_DIR`,
  `DSH_AGY_MEDIA_TTL_MS`.
- `agy_ask` gains `readPaths` (inline text files into the one-shot prompt;
  binaries skipped with a note) and `schema` (JSON Schema enforced via
  `--json-schema`).
- MCP reverse bridge (experimental, `mcpBridge: true` / `DSH_AGY_MCP_BRIDGE=1`):
  agy can call DSH-side tools through a loopback, token-guarded endpoint plus a
  zero-dep stdio MCP server merged into the workspace `.mcp.json`.
  `mcpToolAllowlist` restricts the exposed set; `run_code` / `agy_ask` are
  never bridged.
- Abort semantics locked by a regression test: everything the model produced
  before the caller hits stop is preserved (open block closed, then failure
  finish).
- 12 new tests (51 total).

## 0.1.5 (2026-08-19)

- README restructured into a single bilingual page: Chinese first, then
  English (README.zh.md removed; package files list updated).
- Releases now publish to npm automatically (NPM_TOKEN secret configured).
