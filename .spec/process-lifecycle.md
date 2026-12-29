# agy 进程生命周期与无窗静默规范（唯一事实源）

> 维度：**一次 agy spawn 何时必须结束、凭什么结束，以及在桌面宿主下如何保持零弹窗闪烁**。

## 1. 三条独立的终止线

| 机制 | 触发 | 结果 |
| --- | --- | --- |
| 活动看门狗 `refreshWatchdog()` | stdout / 非噪声 stderr 数据重挂；超过 `idleBudgetMs` 无活动 | 杀进程树，`timedOut: true` |
| 轮次上限 `armTurnCap()` | `maxTurnMinutes > 0` 的墙钟上限 | 杀进程树，`capped: true` |
| 后台任务宽限 `IDLE_BACKGROUND_GRACE_MS`（5s） | stderr 出现 `root agent idle; waiting ... for background task(s)` | 5s 后杀进程树，`idleGraceTerminated: true` |

所有超时常量统一在 `src/common/timeouts.ts` 定义（`WATCHDOG_GRACE_MS`、`IDLE_BACKGROUND_GRACE_MS`、`ROUTE_TIMEOUT_MS` 等），`process.ts` 只引用不另立常量。

## 2. 终止与收敛不变式

- **stderr 噪声不算活动**：agy 内部守护进程每约 6 分钟打印 `fetchAvailableModels` / `token refreshed` / `loadCodeAssist` / `ListExperiments` 等例行日志，以及 429 重试退避行（`run.go:` 且含 `retrying in` / `RESOURCE_EXHAUSTED` / `code 429`）与斜杠重载提示（`Reloading system slash commands` / `Slash commands unchanged`）。`isBackgroundStderrNoise()` 过滤后再 `refreshWatchdog()`；stdout 始终算活动。
- **root agent idle 必须能收敛（issue #119）**：模型回复全部产出后，agy 在 print 模式下若等待遗留后台任务，5s 宽限后终止；`classifyFailure()` 对 `idleGraceTerminated` 返回 `null` 并合成 `ok: true` 的 result 事件，正常闭合输出块。
- **合成 result 必须带上真实答复（issue #127 / #128）**：回收发生在最终答复「已写入 agy transcript、尚未由 stdout 刷出」的时间窗内时，`synthResult.response` 不能用空串——`recoverFinalReply()` 从 `<brainDir>/.system_generated/logs/transcript.jsonl` 尾部（≤256 KiB，O(1)）恢复**最后一条 `USER_INPUT` 之后**、`content` 非空且**无 `tool_calls`** 的 `PLANNER_RESPONSE`。恢复不到时写入 `IDLE_GRACE_NO_REPLY_NOTICE`（中英双语「结果未确认、可能已执行」），而不是让 DSH 显示「完成」却零正文——空答复会被读成任务成功。
- **`hasResult` 只认 result 事件（issue #124）**：`init` 会写入 `resultConversationId`，若用它判断「已有结果」，合成 result 永远不执行，所有回收轮次都会以 `agy stream ended without a result event` 失败。
- **长会话默认不被缩短，后台辅助调用有界收敛**：`printTimeoutMinutes` 由 `longToolIdleMinutes`（缺省 240）与 `timeoutMs` 取大，并受 `maxTurnMinutes` 约束；但后台辅助调用（`compaction` / `session-title` / `review` / `isCustomAux`）走 `createToolWatchdog(..., { isBackgroundAux: true })`，将 `printTimeoutMinutes` 封顶在 `<= 10` 分钟，并将 `maxTurnMs` 封顶在 `min(timeoutMs, 180_000)`（若配置了更小的 `maxTurnMinutes > 0` 则进一步取小），防止纯文本辅助调用挂死整条会话。
- **同步工具预算可释放**：工具步骤 `DONE`/`ERROR`/`RUNNING` 或模型恢复产出 text/thinking 时清理 `openToolKeys`，恢复 `generationIdleMs`。
- **Headless 权限拦截显式诊断（issue #121）**：当 `permissionMode: 'accept-edits'` 下无头 `agy -p` 因权限门禁无法弹窗而被拦截时，明确给出切换为 `skip` 或 `plan` 的可操作提示，不静默结束。

## 3. Windows 控制台闪窗消除与自更新抢占（issue #23 / #47 / #49）

`agy.exe` 在距上次更新检查 ≥15 分钟时会派生 `--bg-updater` → `agy --version` 孙进程链，分配可见伪控制台产生 0.2~0.4s 闪窗（`AGY_CLI_DISABLE_AUTO_UPDATE=1` 对旧构建不完全生效）。

- `preemptAgyAutoUpdate(env, now)`（`src/runtime/agy/auto-updater.ts`）在每次 `startAgyProcess()` spawn 之前刷新 `<appData>/last_check.timestamp` 与 `<appData>/updater/last_check.timestamp` 的 `mtime`，命中 `agy` 内部的 15 分钟 `skipping update (fast path)`，从源头避免派生 `--bg-updater` 且不影响用户手动执行 `agy update`。
- `PluginConfig.suppressAgyAutoUpdate` 在 Windows 默认 `true`，其余平台默认 `false`。
- 启动探测在插件加载后异步执行并串行化，不在插件加载瞬间阻塞或并发拉起多份 `agy` 进程；固定 4 秒延迟已移除，版本按二进制指纹落盘缓存，配额刷新不等待启动探测。`bootProbeEnabled` 可关闭启动预热。

### Deferred Boot Maintenance 非阻塞不变式

- `scheduleBootMaintenance()` 异步执行 `runMaintenancePassAsync` 并带有重入锁（in-flight guard），避免慢盘或周期调度重叠触发，绝不阻塞宿主 Node 事件循环。
- 宿主启动路径（`runBootHygiene()` / `apply()`）保持零同步子进程调用：macOS 钥匙串校验/修复/创建由 `runMacKeychainHygieneAsync()`（`src/runtime/agy/keychain-async.ts`）在 `apply()` 后异步调度（50ms，早于 1.5s `BOOT_PROBE_DELAY_MS`），按 macOS 启动会话标识 `bootId`（零子进程 `statSync` 系统启动标记）与 `login.keychain-db` `mtimeMs + size`、`com.apple.security.plist` 缓存跳过同一次启动周期内的健康账号，并在系统重启后自动失效重验、避免重启重新锁定隔离钥匙串触发 `SecurityAgent` 弹窗；系统代理探测由 `warmSystemProxyAsync()` 后台预热，`getPoolData()` / `/status` 等读路径统一走 `detectSystemProxyNonBlocking()`；`undici` 拆分至 `dist/undici-runtime.cjs` 并由 `src/host/net.ts` 懒加载。
- 仅用于探针的 `agy` 启动（`usage`、`/credits`、`models`、`acp` 档位探测与预热探针）经 `prepareZeroMcpProbeEnv()`（`src/runtime/agy/probe-home.ts`）将 `HOME`/`USERPROFILE`/`GEMINI_CLI_HOME`/`ANTIGRAVITY_GEMINI_DIR` 重定向至可复用零 MCP 探针目录（空 `mcp_config.json`/`hooks.json`，同步 `.gemini/antigravity-unified-session` 标志；POSIX 符号链接真实 `.gemini/antigravity-cli` 与 macOS `Library`；Windows 下使用真实目录并仅镜像探针所需的轻量文件且自动替换旧版遗留 junction，避免 Go `os.MkdirAll` 在 NTFS junction 上报 `Cannot create a file when that file already exists`，issue #421），避免每次探针拉起用户全部 MCP 服务器与 Electron shim。
- `mcp-sanitize-shim.ts` 在 POSIX 以 `detached: true` 启动真实 MCP 子进程组；收到 stdin EOF、`SIGINT` 或 `SIGTERM` 后先关闭子进程 stdin，再在宽限期（`DSH_MCP_SANITIZE_EOF_GRACE_MS`，默认 `1000ms`）后按进程组 `SIGTERM` → `1000ms` `SIGKILL`（Windows 走 `taskkill /T /F`）收敛，杜绝孤儿 MCP 进程泄漏。在 Electron 宿主下，MCP 桥接与 schema doctor 经 `resolveLightweightNodeRuntime()`（`src/runtime/agy/node-bin.ts`）优先复用系统真实 `node >= 18` 二进制，无可用 `node` 时才回退 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`。
- 后台孤儿 MCP 收割使用基于异步 `execFile` 的 `readProcessTableAsync()`（绝不在延迟维护路径上调用 `execFileSync`）；同步 `readProcessTable()` 仅保留给同步状态检查与测试调用。
- `syncEcosystemToPool()` / `syncEcosystemToPoolAsync()` 通过 `src/features/ecosystem/snapshot.ts` 每轮仅扫描并解析一次主 HOME 目录树与 `mcp_config.json`/`hooks.json`/`config.json`，随后镜像至各隔离账号；跳过依赖、版本控制与缓存目录（`node_modules`、`.git`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`.mypy_cache`）及系统杂项文件（`.DS_Store`、`Thumbs.db`），自动清剪隔离账号中历史遗留的镜像副本；对超出 racy-mtime 窗口（2s）且 `size` 与 `mtimeMs` 一致的文件直接经 `stat` 跳过读取，复制文件时保留源时间戳。

## 4. 验证锚点

- `test/features/background/background-task-hang.test.ts`：idle 宽限终止、stderr 噪声不喂狗。
- `test/integration/issue124-125-regressions.test.ts`：init 不冒充 result、子代理豁免与解除、stdout 唤醒取消回收。
- `test/provider/issue128-idle-reply.test.ts`：transcript 答复恢复、带 `tool_calls` 与上一轮答复都不算、无答复时的提示文案。
- `test/runtime/updater-preempt.test.ts`：隔离 HOME 下 `last_check.timestamp` 创建与刷新、`suppressAgyAutoUpdate: false` 不触碰文件。
- `test/runtime/proxy-keychain.test.ts`：活动看门狗与事件循环阻塞宽限。

## agy 可执行文件探测与诊断（`src/runtime/agy/bin.ts`, PR #133）

spawn 之前必须先定位 `agy`。`resolveAgyBin()` 返回 `null` 时，**必须给出可操作信息**，否则「not found on PATH」会被误读成「没安装」。

- `agyBinCandidates(cfg)` 是唯一的候选列表来源（配置 `agyBin` → `PATH` 各目录 → 平台默认安装位置）；`resolveAgyBin()` 只做「真实可执行优先于 cmd shim」的排序与存在性检查，签名与行为不变。
- `agyBinDiagnostics(cfg)` 返回 `{ probed, configured, installHint }`；`agyNotInstalledMessage()` 据此生成错误文案，包含两种覆盖方式（`agyBin` 配置项、`DSH_AGY_BIN` 环境变量——后者在 `common/config.ts` 里映射进 `cfg.agyBin`）与 `/agy doctor` 指路。头部徽标与 doctor 报告复用同一信息。
- 测试必须**注入 PATH**（`process.env.PATH` 临时替换）而不是假设宿主 PATH 的形态，否则在不同机器/CI 上会假失败。
- 锚点：`test/common/agy-not-installed-diagnostics.test.ts`（候选顺序、PATH 探测、平台安装位置、`agyBin` 优先级、诊断载荷、错误文案、doctor 段落）。

### 自更新中断自愈（`src/runtime/agy/self-heal.ts`，2026-12-17 实机）

现象（session-9a931ef9）：agy 自己的更新器把运行中的 `agy.exe` 改名为 `agy.exe.<FILETIME ticks>.old` 并写出 `.new` 后没有完成换回，而且那次的 `.new` 本身起不来（Go runtime `minpc or maxpc invalid`）。常驻 `agy acp` 仍靠内存里的旧映像服务，直到切模型要重建进程时才失败，此后每一轮都是 `AGY_NOT_INSTALLED`（探测 115 个位置）。

- `resolveAgyBin()` 保持纯探测不变；`resolveAgyBinOrHeal()` 先走正常解析，结果为 `null` 时才调用 `healAgyBinAfterFailedUpdate()`。
- 只扫描 `agyBinCandidates()` 能推导出的安装目录里的 `<exe>.<纯数字>.old` 备份（按 ticks 新→旧）。**永不把 `.new` 当作安装源**：每个候选先复制成同目录临时 `exe`（Windows 必须带 `.exe` 扩展名才能被 CreateProcess 启动），再用真正的 `--version` 证明可运行（退出码 0 且 `parseVersion` 解出版本号，10s 超时、`AGY_CLI_DISABLE_AUTO_UPDATE=1`、`windowsHide`）；通过后才 `rename` 为正式可执行文件名。校验失败的备份原样保留并记入 `rejected`；正式 exe 已存在时绝不覆盖。
- 恢复成功且 `.new` 的 mtime 已超过 `STAGED_UPDATE_SETTLE_MS`（60s）时，将它改名为同目录 `.new.corrupt-<时间戳>-<pid>` 隔离，防止下一次更新重试盲换；新鲜的 `.new` 视为仍在下载，不触碰。
- 宿主 `services.ts` 的 `bin()`、warmup probe 与 `dsh-agy-image` 均走 `resolveAgyBinOrHeal()`；宿主恢复成功时打印一行 `[agy-bin] restored agy <version> from <backup> ...`。`binCache` 为 `null` 时本来就会重解析，所以恢复后无需重启 DSH 或插件。
- 锚点：`test/runtime/agy-bin-self-heal.test.ts`（备份名匹配与排序、跳过校验失败的新备份、用临时副本做 `--version` 证明、过期/新鲜 `.new`、无可用备份、已有 exe 不覆盖、默认校验器真/假样本）。

## 后台等待收割器（`src/runtime/agy/process.ts`, `idle-line.ts`, issues #124/#144）

agy 在等待自己派发的工作时会打印 `root agent idle; waiting for N background task(s)`。收割器的唯一目的是回收**僵尸等待**，绝不能误伤健康轮次。

- **N 由 agy 报告，是权威信号**：`N > 0` → 不武装收割器（任何宽限期长度都不足以让终止变正确）；`N = 0` 或该行无数字 → 走宽限期路径。
- 宽限期由 `idleGraceMinutes`（`DSH_AGY_IDLE_GRACE_MINUTES`）决定，默认 10 分钟，必须低于普通生成的空闲预算；`0` 关闭收割器，此时由活动看门狗与 `maxTurnMinutes` 兜底。
- 收割器在**任意未完成工具步骤**期间挂起（不只是子代理类工具），最后一步完成后重新武装——`run_command` 启动的构建与子代理等待是同一类情形。
- 教训：初版把「5 秒」当作经验值硬编码，而 agy 早已在日志里给出更可靠的判据。**能从协议里读到的信息，不要用时间猜。**
- **两种措辞都要解析**：`waiting for N background task(s)` 与 `waiting up to <duration> for N background task(s)`（agy 两种都会输出）。只匹配前者会让后者返回 `null`、从而在正数计数下仍然武装收割器（PR #147）。
- **被收割的轮次必须留下可消费的收尾**：SIGTERM 时 agy 可能刷出 `{ ok: false, response: '' }` 空结果。判据是 `hasConsumableResult`（`ok` 或非空 `response`），不是裸 `hasResult`——否则恢复逻辑被跳过、而 `EventMapper` 又忽略空结果，最终仍是 `INVALID_OUTPUT`。
- **死续接不得被重放**：settled recording 在续接点之后既无可消费 result、也无可切割工具步骤时，每次重试都会重驱同一份 recording（毫秒级失败直到耗尽）。`hasFinishableEventFrom(from, cutOnTool)` 让适配器遗忘它并新起尝试；注意判据必须包含**工具步骤**维度，只看 result 会把「工具步骤中途被切断」误判为死 recording 并重跑已完成的工作。
- **进程级死亡必须复活，不能重放**：settled recording 若以 `PROCESS_EXIT` / `TIMEOUT` / `INVALID_OUTPUT` 收尾（`isRevivableFailure`），其 recording 已随进程一起失效——重驱它只会在 8~200ms 内原样抛回同一条错误，DSH 的重试预算被空转耗尽（实测 2026-11-23：5 次重试耗时 8/10/8/8/193ms）。适配器必须 `runs.forget()` 并重新组装一次尝试（新 `agy acp`），由外层 `dsh-llm-retry` 的有界重试兜底。账号级错误（`RATE_LIMIT`/`ELIGIBILITY`/`NETWORK`/`OVERLOADED`/`AUTH`）仍走 `claimFailover` 换号路径，不得并入这一类，否则单进程崩溃会误触发换号（锚点：`test/provider/idle-grace-empty-result-and-dead-continuation.test.ts`）。
- **豁免必须撑过「等待前的状态回复」**（#148）：agy 要求模型在转后台后先发一句 text/thinking，之后才打印 idle 行。因此 `text`/`thinking` 只能恢复正常空闲**预算**，不得取消「后台等待」豁免；`state === 'RUNNING'` 对 `schedule` 类确定性等待意味着「仍在等」，需登记到终态。
- **`run_command` 不得整体豁免**（#119/#124）：它同样用于守护进程（dev server、watcher），回收它们正是 #119 的目的。后台构建靠 agy 自报的 `N > 0` 保护即可——**用协议信号，而不是给工具开后门**。
- 锚点：`test/features/background/issue148-background-wait.test.ts`、`test/integration/issue124-125-regressions.test.ts`、`test/provider/issue144-idle-grace.test.ts`（默认值/配置/环境变量/0 语义/工具挂起/正数不收割/up-to 措辞）、`test/features/background/background-task-hang.test.ts`（0 计数仍收割）、`test/provider/idle-grace-empty-result-and-dead-continuation.test.ts`（空结果恢复 + 死续接遗忘）。

## 回合以「正在运行 … 完成后立即 …」收尾 = 未完成回合（`src/common/announcement.ts`, 2026-11-24）

实测 `session-e778203d`（2026-11-23 16:46Z）：agy 的最后一条正文是「正在运行 Windows Vulkan RTX 2080 Ti 实机多场景截帧…，完成后立即审图与精修。」，随后 `finish: stop`。**当时 agy 里没有任何东西在跑**（无未完成工具步骤、无后台任务、无 schedule），于是关掉了所有唤醒路径的资格，回合以 `completed` 结束、会话静默 16 小时，用户只能手动问「好了吗」。

- **承诺不是结果**：`isInProgressAnnouncement(text)` 判定「状态播报」形态（`正在运行/正在截/正在构建`、`完成后立即/随后`、`稍后汇报`、`waiting… once it finishes` 等），长度 ≤320 字符且不是 Markdown 报告形态（标题/列表/代码块）。
- **一次有界续接**：`BackgroundWakeWatcher.maybeNudgeAnnouncement()` 在该轮**已经执行过工具**、且**确实没有未完成的后台工具/schedule/ACP 调用**时（那些属于后台唤醒路径，重复驱动会双重执行），延迟 `announcementNudgeDelayMs`（默认 6s，等 `finish` 与 `turn/end` 落盘）后通过 `agent.followup()` 注入一条 `plugin:agy-link` notice，要求 agy 立刻执行它自己宣布的动作并给出结果。
- **不依赖 `backgroundWakeup`**：跨回合唤醒默认开启（显式关闭后不再自动唤醒），但「把承诺当结果」在任何配置下都不该静默结束，因此这条修复**不受该开关控制**。
- **上限**：每轮次代（generation）最多 1 次、每会话最多 3 次（`MAX_ANNOUNCEMENT_NUDGES`）；新回合开始（`onAttemptStart`）、人工发言、失败/被取代的尝试都会取消或跳过。状态面板 `backgroundWakeState.announcementNudges` 计数。
- 锚点：`test/common/announcement-nudge.test.ts`。

## 5. 常驻 `agy acp` 传输通道与 CLI 参数透传

- **传输通道（`transport: 'cli' | 'acp'`，默认 `'acp'`）**：
  - `'cli'` 为每轮短生命周期 `agy -p` 子进程；`'acp'` 通过 `AcpSessionPool` + `AcpProcess`（`src/features/acp/`）复用常驻 `agy acp` stdio JSON-RPC 进程，保持会话并降低冷启动开销。
  - **惰性清扫定时器**：`AcpSessionPool` 在构造函数中**绝不创建**后台 `setInterval`，仅在首次 `acquireProcess()` 时启动，并在进程全部退出/驱逐或 `dispose()` 时立刻清理，防止空闲定时器泄漏。
  - **进程池空闲不是回合运行时长**：前台 `AcpProcess.prompt()` 未结束时，`evictIdle()` 不得回收该进程，与后台唤醒开关无关。最后一个前台 prompt 成功、失败或取消后，才重新开始计算进程池空闲时间；真正空闲进程仍按默认 15 分钟回收。正常的轮内超时不变，主动空闲回收记录 PID 和空闲时长。回归：`test/features/acp/acp-pool-idle.test.ts`。
- **前置失败自动回退与辅助路由**：`runAgyAttempt()` 先评估并执行 `runAcpAttempt()`，仅在 ACP 不可用或流式启动前返回 `null` 回退时才分配 CLI `RunRecording` / `snapshotConversations` / `buildSpawnArgs`（避免每轮 ACP 泄漏未结算的 CLI recording、重复 `ensureFreshToken` 或回退时滞后账号绑定）；回退时保留并发/凭据槽并撤防旧 handoff 计时器；当存在 `--json-schema` 或 `--settings` 时自动走 CLI 通道；`isAux` 辅助调用（如 `session-title` / `compaction` / `translation` / `review`）在无上述 CLI 专属覆盖时复用 `agy acp`（应用 ≤180s `maxTurnMs` 与 `longToolIdleMs = 0` 有界收敛），且非持久化临时辅助会话（`isAux && !persistBinding`）在轮次 settle 后通过 `AcpProcess.closeSession()` 主动 `session/close` 回收，防止 `openSessions` 累积。`AcpProcess` 探测并透传 `agy 1.5+` 的 `_meta.antigravity.systemPrompt.append` 能力，在 `session/resume`/`session/load` 传入 `additionalDirectories` 并立刻关闭空回放的 `session/load` 会话，且 `applyAcpSessionConfig` 在 `plan → skip` 切回时显式下发 `session/set_mode: default`、不为失败 RPC 写缓存；**进入 `plan` 的 `session/set_mode` 失败必须 fail-closed 抛错**，绝不能静默沿用未知/可写模式继续执行（issue #319）；`AcpSessionPool` 对 `|scope:` 桥接进程维持常规 `maxProcesses` 豁免同时以 `maxScopedProcesses`（默认 `max(maxProcesses, 4)`）封顶防止无界增长；`runAcpAttempt` 在 `TIMEOUT` 或 `proc.isBusy` 残留时主动 `discardProcess` 丢弃卡死进程。
- **ACP 按会话桥接**。仅 `mcpConfigScope: acp` 使用会话描述符。账号、权限模式、沙箱、agent、启动设置与平台隔离条件相同的席位共享一个 ACP 子进程。进程环境不携带首席的 `DSH_MCP_ROUTE` 或 `DSH_MCP_SESSION`，因此池键不含 `|session:` 和 `|scope:`。默认 `global` 以及 `workspace`、`both` 继续沿用进程路由。
- **描述符寿命**。agy 1.5.32 协议探针中，改变路由后重新 load 会启动新的 stdio 服务。关闭会话后旧服务仍能响应列表刷新。每个桥实例持有独立随机密钥，按 DSH 会话名做 HMAC-SHA256，描述符中的路由跨步骤和 load 保持稳定。服务名继续按端口与会话哈希区分，缺少会话名时使用独立的一次性身份。
- **授权寿命**。一次 ACP 请求只绑定一次。每次 `agy_tool` 续播会替换步骤对象，宿主用同一 agent 和组装时的回合信号确认归属。工具集释放到下一步接管之间，宿主在原授权内限时等待工具发现、调用或重试，默认 1.5 秒。每次恢复重新检查授权与工具范围。stdio 不跨请求自行重试。回合结束、中止、关闭和进程退出撤销授权并唤醒等待者，旧请求不得借用新绑定。缓存清理仍以确认关闭和进程退出为准，保留同一缓存键的其他持有者。
- **共享进程回收**。每个进程累计记录不同的会话路由，关闭不减计数。达到 32 个后，在空闲通知或周期扫描时检查活动请求、正在打开或加载的会话、后台保留和工作子进程。全部空闲才优雅回收。该阈值不限制正在工作的并发数。
- **两级兼容检查**。进程键还比较二进制、启动 cwd、启动目录集合（含自定义 mediaDir）、更新预防、账号身份和隔离环境。不可通过合并多个会话的目录权限来扩大复用。会话键将 cwd、去重排序的额外目录和 #378 的 MCP 指纹一起比较。仅轮换路由不重开，目录或服务变化必须确认旧会话关闭再恢复。fork 只用持有源会话的兼容进程，找不到时交还上层检查点路径。
- **占用与撤权**。进程实例表示代次，独立 claim 表示一次 opening 或 attempt。打开、恢复、fork、身份检查和 prompt 全程持有占用。prompt 完成或取消立刻撤销桥授权。同步及流式结算均在后台登记或会话关闭交接后才释放占用。未确认关闭的会话保留属主，禁止双重恢复。交接等待返回后重新检查会话数和当前占用，禁止用等待前的数量判定能否结束旧进程。
- **回收裁决**。池内 `requestExit` 统一处理容量、TTL、轮换、故障和卸载。接单进程先停止新准入，排空后终止，直到实际退出仍跟踪 PID。过期只告警，活动 prompt、开关会话、后台保留和活跃 worker 均须受到保护。空闲的已开会话逐个确认关闭。只有已确认认证失败、错号、明确删除或卸载允许撤销整代。身份未证明按 NETWORK 处理，排空旧代，不隔离账号。超时、残留 busy 和空回退只处理故障 SID。容量不足时限制新进程，不能强杀仍有工作的邻居。回归见 `test/features/acp/acp-generation.test.ts` 和 `acp-multiplex.test.ts`。
  - **ACP 命令清单捕获**：`AcpProcess`（`src/features/acp/protocol.ts` / `client.ts`）捕获 `session/update` 中的 `available_commands_update` 并经 `AcpSessionPool.status()` 暴露给 `/acmd list`，不产生冗余聊天事件。
  - **`a`-前缀全量斜杠命令适配（`src/host/agy-slash-commands.ts`、`src/provider/leading-slash.ts`）**：
    - **直入当前会话（无二次确认、`images: true`）**：`/aplan`（联动 `createForcedPlanGuard` 单次只读 `plan` 权限并尽量进入宿主 `planMode`）、`/agoal`（新建目标时联动 DSH `goals` 立项并自动 `followup` 启动首轮；支持 `status|pause|resume|complete|clear|edit`）、`/agrill`（`/grill-me`）、`/aboost`、`/aswarm`（`/swarm` 附单槽护栏提示）、`/ateamwork`（`/teamwork`）、`/aschedule`（`/schedule` 附 `backgroundWakeup` 提示）、`/abrowser`（`/browser`）、`/acmd`（万能原生斜杠直通 + `list` 查看 ACP 通告命令）。非 Antigravity 提供方会话调用 `agy` 专属直通命令时提前拒止，避免误投给其他模型。
    - **尾部摘要与系统提示保序**：`buildPromptPlan()` 通过 `extractLeadingAgySlash` / `formatWithLeadingAgySlash` 将首行单段 `/command` 固定在字符索引 0（`System instructions:` 与摘要置后），防止 `wrapLiveRequest` 或前置指令吞掉 `agy` 斜杠展开；历史摘要仍由 `defuseQuotedSlashCommands`（含 `/swarm`、`/btw`、`/fork`）中和引用命令。
    - **元操作与旁路隔离**：`/atw` 保持独立只读卡片；`/acompact`、`/afork`、`/alearn` 复用 `slash-bridge.ts` 保持轻量化执行与绑定/文件管理，不污染主聊天历史；客户端 `src/client/slash-commands.ts` 抑制空白直通结果卡片并保留正文与错误回显。
  - **活跃期后台配额刷新让路**：`AccountQuotaRefresher`（`src/features/quota/freshness.ts`）通过 `isBusy: () => adapter.activeRunCount() > 0` 感知前台会话忙闲；回合进行中触发 `onAccountUsed` 时延迟重试（默认 5s，使用 `.unref()` 定时器），避免与交互轮次争抢 `agy -p /usage` 子进程与凭据槽。
  - **Windows 凭据槽安全**：在 Windows 下切号时，`AcpSessionPool.acquireProcess()` 会主动 `evictOtherAccounts()` 停止旧账号常驻进程接单并排空，避免并发凭据槽冲突。
  - **ACP 轮内超时对齐**：`AcpProcess.prompt()` 同样遵循 `timeoutMs` 空闲看门狗、工具进行中切换至 `longToolIdleMs`、`maxTurnMs` 硬上限以及 `AbortSignal` 触发 `session/cancel`。
  - **正在跑的轮次绝不算空闲**：`AcpProcess.isBusy`（任一 `session/prompt` 仍在 `pending`）为真时，`evictIdle()` 与容量淘汰（`pickCapacityVictim()`）都必须跳过它，并把 `lastUsedAt` 重新盖成 now；同时 `handleLine()` 在**每一帧**入站消息上刷新 `lastUsedAt`。原因（第 4 节同源实况）：镜像工具模式下整轮只发 1 次 `session/prompt`，其后只有流式 `session/update`，旧的「只在实际发出 RPC 时更新」让一个跑了 15 分钟的活轮次看起来完全空闲，被 `closeGracefully` → `killTree` 杀掉（`agy acp exited (code=1, signal=null)`）。池在满容量且全部进程都在轮内时**宁可控额超配一个新进程，也不杀活轮次**。
  - 锚点：`test/features/acp/acp-busy-idle-guard.test.ts`（`isBusy` 生命周期、入站帧刷新、`evictIdle`/容量淘汰豁免）。
  - **关闭必须整组升级，单发 SIGTERM 不算终止**：`AcpProcess.close()` 复用 `killTree()`（POSIX：进程组 `SIGTERM` → 3s `SIGKILL`；Windows：`taskkill /T /F`），ACP 子进程在 POSIX 以 `detached` 启动以成为进程组组长。agy 会挂上优雅退出钩子并忽略 SIGTERM，旧实现「先 `procs.delete()` 再 `child.kill()`」会把它变成隐形孤儿——2026-11-23 实测 pid 75365 在池遗忘后存活 12+ 分钟，每 60s 刷 `You are not logged into Antigravity`，并带着 6 个 MCP 子进程。
  - **残留对账（strays）**：`AcpSessionPool` 的 60s sweep 调用 `StraySweeper.reap(now, trackedPids)`——只匹配 `parentPid === process.pid` 且命令形态为 `agy[.exe] acp …` 的**直系**子进程，排除 live/draining/terminating 跟踪集合，先杀后代再杀根（避免 MCP 子进程被 reparent 后长存）。`status()` 以 15s 节流刷新（`StraySweeper.observe`）：池内还有 live/draining 进程时只观察不杀（读徽标不得有副作用）；池内为空时同一次扫描可直接回收——此刻不存在任何合法属主，而空闲孤儿会拿着已失效的凭据继续轮询 Google，并同时回报 `strayProcesses` / `strayPids` / `reapedStrays`。第二个 DSH 实例或终端里的 `agy` 因 parentPid 不符永不被误杀。
  - **扫描绝不能阻塞宿主事件循环（issue #229）**：真实机器 deps 带 `listAsync`（`readProcessTableAsync`，`execFile` 而非 `execFileSync`）。Windows 上一轮 `powershell.exe Get-CimInstance` 约 950 ms，旧的同步 `sweepStrays()` 让 `/status`（每 15s）与 `evictIdle()`（每 60s）把整个 DSH Host 冻住 ~1s。现在 `observe()` / `reap()` 立即返回上一次观测并把 `reapStrayAcpProcessesAsync()` 放到后台：在途扫描用 `inFlight` 去重（并发 `status()` 共享一次读表）；**跟踪集合在读表之后才求值**（`input` 是 thunk），扫描期间池新拉起的 `agy acp` 子进程已在 `trackedPids()` 中、绝不会被误判为残留；`dispose()` 之后落地的扫描只观测不杀（`canKill` 守卫）；杀后的复盘读表同样异步，徽标不保留坟场。只有未提供 `listAsync` 的测试 deps 保留同步路径，使断言在同一 tick 看到回收。锚点：`test/features/acp/acp-strays-async.test.ts`。
  - **徽标必须描述机器，不是池内 map**：控制台「n 进程 · m 会话」的 n = `activeProcesses + drainingProcesses + strayProcesses`，draining/stray 非零时追加说明。只数池内 map 正是 2026-11-23「面板显示 1 进程、实际 2 个 agy acp」的根因。
  - **ACP 首帧输出即持久化绑定与后台任务等待可见性（`src/features/acp/bg-wait-notice.ts`、`src/features/subagent/task-activity.ts`）**：`runAcpAttempt()` 在 `onFirstOutput` 立即调用 `persistInterimAcpBinding()` 落盘新 `conversationId`（若沿用既有 `input.binding` 则保留其 `lastMessageCount`/`lastSurfaceChars`/`lastCompactionKey`/`sentImageIds` 直到 `finalizeAttempt` 结算；若为新建会话且已传入 `input.messages`，则按初始消息长度与 `bindingWatermarks()` 初始化水位，避免后续轮内插话从 0 重建 `foreign` 摘要），防止用户在长后台任务期间中止或重启丢失 ACP 会话而退化为冷启动全量重压；`TaskActivityTracker` 将本轮新产生的 `task-*.log` 并入 `SubagentTracker.snapshot()` 头部运行胶囊，`BackgroundWaitMonitor` 在主回复输出完毕后静默等待后台任务超过 12s 时发出单次双语 `[后台等待]` 提示，明确告知点击停止将中止后台任务。锚点：`test/features/acp/acp-early-binding-and-bg-wait.test.ts`。
  - **Windows WSL 路径凭据同步与 ACP 预流鉴权自愈（主账号与所有隔离账号通用，`src/domain/credentials/docs.ts`、`src/features/quota/token.ts`、`src/features/acp/auth-heal.ts`）**：当 `cwd` 为 `\\wsl.localhost\...` / `\\wsl$\...` UNC 路径时，Windows 版 `agy` 跳过系统 Credential Manager 转读 `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token`。主账号在启动前（5 分钟安全窗）、凭据刷新、`reinstallCredential` 及 `importRefreshToken` 时将该文件同步更新为纯 JSON 最新凭据（绕开旧 revoked `refresh_token` 导致的跨授权写锁死，同时保留非 win32 护栏）；隔离账号在启动前与租约回收写回时解包 `go-keyring-base64:` 并按 `.bak` 自愈；`AcpProcess.restoreSession()` 遇到 `auth_required` / `invalid_grant` 立即上抛，`runAcpAttempt()` 丢弃未登录进程并刷新重装凭据后重试一次，`AcpSessionPool` 在 Windows 区分 `|wsl` 进程键并在重新登录时驱逐该账号缓存进程。锚点：`test/features/acp/acp-auth-heal-and-wsl-tokens.test.ts`。
- **CLI 参数透传（`src/provider/attempt.ts`, `src/host/oneshot.ts`）**：
  - 支持结构化透传 `--agent`（`agent` / `agyAgent`）、`--settings`（`agySettings`）、`--json-schema`（`agyJsonSchema` / `schemaArgs()` 自动写临时 schema 并清理）、`--sandbox` 与全局额外工作目录 `addDirs`（`DSH_AGY_ADD_DIRS` / `/agy add-dir`，经 `mergeAddDirs` 同时注入 CLI `--add-dir` 与 ACP `additionalDirectories`）。
- **ACP 交互式权限桥接（`src/features/acp/turn-format.ts`, `protocol.ts`, `client.ts`）**：
  - 在 `auto` / `accept-edits` 模式下，非辅助主回合通过 `bindAcpPermissionBridge()` 将 `agy acp` 的 `session/request_permission` 请求转交给宿主 `ApprovalService`（`requestDshApproval`），按决定映射 `allow_once` / `reject_once` / `cancelled`；无头/未挂载服务（`'unavailable'`）回退 ACP 默认同步策略，回调异常时 fail-closed 拒绝。
  - **本地会话存储管理（`src/features/conversations/service.ts`, `src/host/commands/conversations.ts`, `src/transport/http/routes/conversations.ts`）**：
    - 封装 `agy conversations <list|clean|compact>`（`agy 1.5.20+`），暴露 `/agy conversations` 与 `/plugins/agy-link/conversations/{list,clean,compact}`（`list` 仅 GET，`clean`/`compact` 仅 POST；`clean` 默认 `--dry-run`，严格校验 ID / 时长 / 大小参数）。
  - **全通道瞬态上游/策略横幅识别与同会话自愈（`src/common/types/diagnostics.ts`, `src/provider/mapper/event-mapper.ts`, `src/provider/attempt-outcome.ts`, `src/features/acp/run-attempt.ts`, `src/host/run-settlement.ts`, `src/host/oneshot.ts`）**：
    - `isAgyFailureBanner` / `isTransientUpstreamBanner` / `extractAgyFailureBanner` 统一识别 agy 以 `end_turn` / `ok: true` 吐出的 1–2 行失败横幅（`UNAUTHENTICATED 401` / `NOT_FOUND 404` / `INTERNAL 500` / `UNAVAILABLE 503` / `DEADLINE_EXCEEDED 504`、`There was a network issue connecting to the server`、`Our servers are experiencing high traffic`、`Model produced invalid output`、`proxyconnect` 与确定性策略横幅如 `#3501`），绝不误吞为绿色正常回复；合法中文/自定义 `⚠` 警示保留原样。
    - `EventMapper` 与 `TrailingBannerTracker` 在分片与快照流中抑制横幅泄露到助手正文；`classifyFailure` / `classifyRun` 将网络/高负载横幅映射为可重试 `NETWORK` / `OVERLOADED`（不误触发 `AUTH` 隔离），其余瞬态横幅映射为 `PROCESS_EXIT`，非瞬态策略横幅映射为 `AGY_ERROR`。
    - **ACP 轮内自愈**：首输出前即出现瞬态横幅仍丢弃病灶进程回退 CLI `-p`；若本轮已产出真实工具/思考进度后再落入瞬态横幅，`recoverAcpPromptResult()` 在同一 ACP 会话内执行有界退避重推（最多 2 次 `"Continue and provide your response."`），不中断长工具链；一次性 `runAgyOnce` 与 `settleRunFailure` 对齐同口径重试（最多 2 次）且不冷却健康账号。锚点：`test/features/acp/acp-transient-banners.test.ts`、`test/provider/mapper.test.ts`、`test/provider/failure-classifier.test.ts`、`test/provider/run-settlement.test.ts`。
- **跨回合后台唤醒（`src/features/background/watcher.ts`, `BackgroundWakeWatcher`）**：
  - **默认开启**：`backgroundWakeup` 默认 `true`；显式关闭（设置页「跨回合后台自动唤醒」/ `/agy wakeup off` / `DSH_AGY_BACKGROUND_WAKEUP=0`）时下列保留与唤醒逻辑一律不启动。ACP 常驻进程的回合后保留（`retainSession` / `attachAcpWatch`）同样受这一个开关控制，`transport` 只决定走哪条通道，两者不互相隐式启用。
  - 当回合结束前触发过一次性 `schedule`（`DurationSeconds > 0` 且未在同回合内完成）、存在 `RUNNING` 后台工具/`SUBAGENT_STATE_ALIVE` 子代理或 ACP 后台会话时，宿主按 `backgroundWakeupTtlMinutes` / `backgroundWakeupMaxPerSession` 保留任务/子代理/ACP 观察与 `.system_generated/` + ACP 会话监听；一次性 `schedule` 定时器按其真实延迟独立计时，不被 TTL 截断（超过 Node 32 位定时器上限的延迟分段重排，`DurationSeconds` 上限 366 天），并在不归档、无活跃 `liveRun`、`agent.status !== 'running'` 且无重复入队 notice 时通过 `sessionController.resolveAgent` + `agent.followup(createUserMessage({ source: { kind: 'plugin:agy-link', form: 'notice', summary } }))` 唤醒 DSH 会话；`AcpSessionPool.evictIdle()` 对受保留的后台 ACP 会话豁免空闲超时驱逐。唤醒通知的来源必须使用生产者自有 kind（`src/common/agy-link-source.ts` 的 `plugin:agy-link`）；会话格式 v4 会拒绝已退役的 `{ kind: 'plugin', plugin: 'agy-link' }` 包装并在落盘前丢弃整批消息。
  - **一次性 `schedule` 挂起即收尾（issue #225，`runAcpTurn`）**：ACP 通道下 agy 的级联会在内置 `schedule` 定时器上停驻到到点才结束 `session/prompt`——DSH 回合因此永不结束、用户新消息只能排队，到点通知还落回同一回合。`runAcpTurn` 跟踪 `tool_call`/`tool_call_update`：名称为 `schedule` 且 `DurationSeconds > 0` 的调用完成（`completed`）后，若**没有其他前台工具在跑**且模型静默满 `scheduleReleaseSeconds`（默认 10s；每次更新重新计时），即 `cancelSession` 并以 `{ stopReason: 'end_turn', _agyScheduleRelease: true }` 结束本次 prompt；记录里追加一条 `[定时巡检]` 双语 notice。随后正常的 `extractAttemptBackgroundSignals → armScheduleTimer → agent.followup` 链路在 DSH 进程内独立计时并到点开新回合。只在 `backgroundWakeup` 开启时武装（关闭时没有 DSH 侧唤醒，回合必须为 agy 的定时器保持打开）；`scheduleReleaseSeconds = 0` 关闭；cron-only、失败、未完成的 schedule 调用一律不释放。锚点：`test/features/acp/acp-schedule-release.test.ts`。
  - **非释放 ACP 原生定时器与本地兜底去重（issue #467，`src/features/background/acp-watch.ts`）**：当同回合并行调用了其他非 `schedule` 工具导致未触发 `scheduleReleased` 时，agy 原生定时器仍然存活，DSH 本地 `schedule` 定时器（标记 `PendingScheduleTimer.nativeAcp: true`）仅作为原生定时器失效时的兜底。原生定时器到点（`dueAt` 为原始 `delayMs + 2s`）时若检测到原生波次/前台回合正在活动（`isNativeAcpBusy`：`activeTurn` / `acpAutonomousActive` / `acpActiveTools.size > 0` / `acpReportText` 非空 / `acpReportTimer` 未空），本地兜底按 2s 分片延后且最长不超过原始 `dueAt` 后 90s，绝不在原生波次中途注入重复 `[Background Task Wakeup]`。当原生 ACP 报告经 `flushAcpReport` 直呈或作为 `acp` 报告唤醒交付、或经 `noteAcpReport` 确认落屏时，`clearNativeScheduleFallbacks` 清理所有 `nativeAcp` 且 `dueAt <= now + 15s` 的兜底定时器（同时登记 `seenWakeKeys` 防重入），并剔除 `st.pendingNotices` 中已排队的 `kind === 'schedule'` 通知；未来到期的定时器不受影响，`TimerCondition` 匹配语义保持不变。原生定时器完全静默未触发时本地兜底仍在 `delayMs + 2s` 正常唤醒；CLI 与 `scheduleReleased: true` 的主定时器逻辑不变。锚点：`test/features/background/acp-schedule-native-dedupe-467.test.ts`。
  - **ACP 回合内异步续流保持与防双唤醒竞态（issue #290，`src/features/acp/bg-hold.ts`、`bg-hold-tracker.ts`、`bg-hold-fs.ts`、`src/features/background/acp-watch.ts`）**：当 `session/prompt` 在本回合创建的非守护后台任务（`task-NNN`）、本回合 `invoke_subagent` / `send_message` 子代理（构造期对既有永久保持 `SUBAGENT_STATE_ALIVE` 的历史描述符做基线剔除）、`swarm add` / `swarm_wait` 或未释放的一次性 `schedule` 尚未完成前提前以 `end_turn` 返回时，`runAcpPrompt` 直接进入 `holdAcpAsyncTurnIfNeeded()`（无 `usageTailer` 轮询盲区，`transcript.jsonl` 尾部 `usageTailer` 冲刷延后至保持结束），锁定 `pool.retainSession` 并实时把 agy 原生 `<SYSTEM_MESSAGE>` 自治波流转进同一条 DSH 记录；若原生唤醒在 `nativeWakeGraceMs` 后仍无响应，则发出有界轮内续跑并在结束后 `finishAutonomousWave(true)` 核销完成态。显式放行 `IsDaemon`、cron、`#225` `scheduleReleaseSeconds` 及 `AbortSignal` 取消。回放 `transcript.jsonl` 时，`GENERIC / RUNNING` 中的 `schedule` 定时器条目（`Task Description: Timer: ...` / `Cron: ...` 或关联前序 `PLANNER_RESPONSE` `schedule` 调用）**绝不写入无截止时间的 `pendingTasks`**（`Cron:` 即使出现在混合工具步也直接归入 `daemonTasks`；一次性定时器通过 `reconcileTranscriptSchedule()` 与 `pendingSchedules` 绑定并继承 `DurationSeconds` 与 `TimerCondition`）；`matchesTimerCondition()` 同时支持 `<sid>/task-N` 条件与裸 `task-N` 发送者（`tasks/*.log` 退出 / `brain-poll`）的边界精确匹配；`refreshFromDisk()` 先顺序回放 `transcript.jsonl` 第一趟（工具调用、任务/定时器登记与 `SYSTEM_MESSAGE`），再扫描子代理/消息/任务日志并结算过期定时器（进入 `holdEntered` 前已过期的 `schedule` 不得递增 `lastCompletionSeq` 或触发误保持），最后再执行第二趟 `PLANNER_RESPONSE` 因果序号推进；`manage_task(kill)` 在流式阶段即登记 `resolvedScheduleTokens` 以便后续 transcript 关联后立即核销。回合结束后若仍由 `BackgroundWakeWatcher` 接管，则通过 `deferBrainNoticeForAcp()` 与 `armAcpToolGrace()` 跟踪 `acpAutonomousActive` / `acpActiveTools` 状态，避免磁盘 `brain-poll` 与原生 ACP 方案 A 直呈互相竞态引发双唤醒；同时修正 `brain-poll.ts` / `bg-hold-fs.ts` 消息去重顺序（先查 `msgId` / `dedupKey` 再记入文件名 `stem`），防止 `<id>.json` 或无 `id` 消息被自身误跳过。锚点：`test/features/acp/acp-async-hold-and-wakeup-race.test.ts`、`test/features/acp/acp-async-hold-false-positives.test.ts`。
- **锚点**：`test/features/acp/acp.test.ts`、`test/features/acp/acp-kill-tree.test.ts`（忽略 SIGTERM 的子进程+孙进程必须真死）、`test/features/acp/acp-strays.test.ts`（命令形态/直系筛选/杀序）、`test/features/acp/acp-pool-strays.test.ts`（status 只观察、evictIdle 才杀、draining 不误杀）、`test/features/acp/acp-strays-async.test.ts`（异步读表不阻塞、在途去重、读表后求值跟踪集合、dispose 后只观测）、`test/features/acp/acp-async-hold-and-wakeup-race.test.ts`、`test/host/mcp-ready-disposal.test.ts`、`test/transport/http-contract-*.test.ts`、`test/features/background/background-followup-wakeup.test.ts`。

## 5b. 宿主热路径不得同步阻塞：`getConfig` 走 TTL 缓存

- **`getConfig` 走 2s TTL 缓存（issue #229，`src/host/config-cache.ts`）**：`getConfig` 位于每条热路径（`/status` 轮询、`/session-view`、钩子分发、逐事件适配器判断），而 `resolveConfig` 每次都重读 `runtime-overrides.json`（`existsSync` + `readFileSync` + `JSON.parse`）并遍历 ~65 个 `process.env.DSH_AGY_*`（Windows 上每个都是 `GetEnvironmentVariableW`），在 DSH Host 的 V8 CPU profile 里 22 秒样本占 ~660 ms。`createCachedConfigResolver` 让突发读取命中内存；宿主自己写覆盖文件（`setOverride`）时立即 `invalidate()`，因此设置面板与 `/agy` 配置子命令下一次读取即生效；外部手改文件或 env 变化最多 2s 后可见（进程内没有运行时改写 `DSH_AGY_*` env 的路径，env 实质是进程常量）。同一原则的另一面是第 4 节的残留对账异步化：真实机器上的 `readProcessTable` 一律走 `readProcessTableAsync`。锚点：`test/host/config-cache.test.ts`、`test/host/services.test.ts`（env 断言需先拨动缓存时钟）。

## 6. `agy_tool` 镜像工具活性守卫与 `UNKNOWN_TOOL` 误报消除

在插件热重载 / Cordis 重新装配 / `tools` 服务重启 / Agent 作用域 `tools.restrict({ allow })`（含 PTC 模式仅暴露 `run_code` 时）场景下，`agy` 本身的工具步骤已完成，但若 `EventMapper` 仍向未注册或不可见的 `agy_tool` 切分 `finish: tool-calls`，DSH 会抛出 `ToolNotFoundError: Error: unknown tool "agy_tool"` 误报卡片并污染后续上下文。

- **动态活性守卫**：`AgyAdapterDeps.isMirrorToolAvailable(sessionId?)` 在宿主中实时校验 `!pluginDisposing && toolsSvcRef.current !== null && mirrorToolDispose.current !== null`，若 `tools.get(name, scope)` 可用则同时校验当前 `sessionId` 对应 agent 作用域对 `agy_tool` 可见。`EventMapper` 在每次切割工具步骤前动态调用 `canCutOnTool()`，而非仅在 span 启动时快照。
- **卸载序不变式**：插件卸载回调（`src/index.ts`）必须先置位 `pluginDisposing = true`，再调用 `acpPool.dispose()` 与 `mirrorToolDispose.current()`，防止进程关闭冲刷出的尾部工具事件仍切割出 doomed `agy_tool` 调用。
- **边界竞态与历史误报降级**：`src/common/mirror-error.ts` 提供统一判定 `isMirrorToolNotFoundText()`：
  - `buildDigest()`（`src/provider/prompt-text.ts`）将历史中的 `Error: unknown tool "agy_tool"` 工具结果改写为中性提示，避免下一轮 `agy` 被误导去排查 `"agy_tool"`；
  - 客户端 `AgyMirrorToolView`（`src/client/toolview/`）与服务端 `presentMirrorResult()`（`src/provider/mirror/present.ts`）将该错误识别为非工具失败（`data-state="ok"` / 不置 `exitCode: 1`），展示「插件重载期间跳过结果回放」提示，真实工具报错保持原样标红。
- **锚点**：`test/provider/mirror-tool-unavailable.test.ts`、`test/integration/inject-race.test.ts`。

## agy CLI 子进程回收与 `--print-timeout` 解耦（2026-12-05）

- **回收器**（`src/runtime/agy/reaper.ts`）：`startAgyProcess` 在 spawn 后登记 `{pid, idleKillMs, kill: killTree}`；stdout / stderr keepalive 调 `touchAgyProcess`；解析到 `result` 事件与 attempt `finally` 调 `markRequestDone`；子进程退出时 `untrackAgyProcess`。一个 120s `unref()` 的共享扫描只处理「已结束请求且静默 >5s」或「静默 > idleKillMs（默认 20 分钟）」的进程。**绝不在 attempt `finally` 里立刻 kill**：后台任务可能正在写完成通知，提前杀会破坏跨轮唤醒。
- **关闭开关**：`agyReaper: false` / `DSH_AGY_REAPER=0` 整体关闭；`agyIdleKillMs: 0` 只关闭 idle 半区。`stopAgyReaper()` 挂在插件 reload 的 `ctx.effect` 上。
- **`--print-timeout` 独立**：`printTimeout`（默认 `4h`，即历史生效值 240m）/ `printTimeoutMs` 只决定 agy 自身可流式输出多久；`longToolIdleMinutes` 只治理进程内工具步骤看门狗。aux/背景分支仍 ≤10 分钟，`maxTurnMinutes` 仍是硬上限。锚点：`test/runtime/agy-reaper.test.ts`、`test/provider/compaction-resilience.test.ts`。