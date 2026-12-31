# 子代理活动镜像（唯一事实源）

> 维度：**后台子代理进度如何进入 DSH 推理通道**。只回答这一件事：谁发现子代理、谁 tail 日志、事件怎样去重与续接不重放。

## 1. 数据流

```
createAttemptRecorder(deps, cfg, account, initialConversationId)   src/provider/attempt.ts
  └── new SubagentTracker({ conversationId, accountHome, onEvent, onQuotaExhausted, noteActivity })
        ├── start() 在 attachProcess 时建立初始历史基线并启动轮询；proc.outcome.finally(stop)
        ├── setConversationId() 由本轮 init / result / drain 的 envelope 驱动（重置并同步父/子基线）
        ├── findBrainDir(cid, accountHome)            src/runtime/agy/db/paths.ts
        ├── pollParentTranscript()                    brain/<cid>/.system_generated/logs/transcript.jsonl（增量监听 SYSTEM 子代理报错通知）
        ├── scanSubagentsForConv(cid)                 brain/<cid>/.system_generated/subagents/*.json
        ├── pollSubagentTranscript(sub)               brain/<sub>/.system_generated/logs/transcript.jsonl
        ├── onQuotaExhausted(info)                    发现可信硬配额耗尽且非 ≤30s 突发时触发池冷却与切号
        └── onEvent({kind:'step', stepKind:'subagent', stepKey, text, raw})
              → rec.append(ev) + watchdog.markEvent()（真实进度喂狗）
```

- `EventMapper` 把 `stepKind:'subagent'` 收敛成一条 `[agy subagent]` 横幅 + 逐行进度，避免每个子代理各起一个 reasoning 块；来自 `TaskActivityTracker` 的 `[后台任务 · <taskId>]` / `[后台通知 · <sender>]` 事件走同一通道并喂活看门狗。
- **ACP thinking 碎片是增量，不是累计快照（issue #322）**：`agent_message_chunk` 与 `agent_thought_chunk` 都是 token 流增量，生产端必须都标 `fragment:true`。`EventMapper` 对带标记的 thinking 直接追加并累积 `emittedByKey`；只有未标标记的 thinking/subagent 才按累计快照走 `suffixDelta`。否则 thinking 每片都会命中 `suffixDelta` 的 `'\n' + next` 回退，表现为约 20 字符一行的碎行。
- `SubagentTracker` 现在同时委托 `TaskActivityTracker`（`src/features/subagent/task-activity.ts`）增量 tail 主会话 `.system_generated/tasks/*.log` 与 `.system_generated/messages/{,undelivered/}*.json`，并在 `runAcpAttempt` 与 `runAgyAttempt` 两条传输路径统一启用；`RUNNING` 工具卡片在 `presentMirrorResult` 与 `EventMapper` 保留可结束切卡语义的同时补充后台任务日志/定时器提示。

## 表头可见性（2026-11-23）

- 表头只展示**正在运行**的子代理：`SubagentControl` 在 `running.length === 0` 时返回 `null`，会话空闲时表头不出现计数胶囊。
- **入口合并进会话面板（2026-12-31）**：DSH 提供 `sessionPanelActivities` 时，编排页入口注册为 `agy-orchestration` 活动，运行中（`snapshot.live` 或有运行中的 agy 子代理）与会话岛的原生子智能体一样显示图标/计数并驱动面板分栏；分栏首位行与运行中的 agy 子代理行都可点击进入编排页。旧宿主没有该服务时回退到头部 `OrchestrationButton` 胶囊；`SubagentControl` 仍在能打开右侧栏「编排」页时返回 `null`，只在没有右侧栏的宿主上保留 `● N` 弹层。v0.6.107 曾把「编排」与「● N」并排渲染且两者指向同一页，属冗余。
- **编排页加载失败要说出原因，不能永久转圈**：`useOrchestration` 连续 `UNAVAILABLE_AFTER_FAILURES`（3）次读不到快照且从未成功过时置 `unavailable`，面板改为显示「宿主未提供 `/plugins/agy-link/orchestration` 路由（前端新、宿主旧），请重启 DSH 或重新加载插件」并提供「重试」；成功一次即清除。典型成因是 DSH 宿主进程在插件更新前启动（前端 bundle 已更新、宿主仍是旧 bundle）。锚点：`test/client/orchestration-header.test.ts`。
- 面板只列运行中的行；**不再有「已结束 N / 展开已结束」**。agy 的子代理描述符会长期保留且状态永远是 `SUBAGENT_STATE_ALIVE`，按描述符做历史列表会让空闲会话永久挂着一个「已结束 45」的面板。
- 计数格式与 DSH 自带后台任务对齐：`● N`（仅运行数，不含历史总数）；面板标题 `子代理 · N`。
- **后台任务与子代理严格分离（issue #258）**：`snapshotSessionSubagents()` 与 `snapshotSubagents()` 在合并多 tracker 时按 `conversationId` 去重（优先保留运行态，否则取最新 `lastAt`），保证计数不翻倍；头部 `SubagentControl` 与 `SessionStatus` 仅计入真实子代理，过滤掉 `typeName === 'Background Task'` 或 `conversationId.startsWith('task:')` 的后台任务行。关闭 `nativeSubagents` 时，非 `mcp_*` 前缀的原生子代理工具在提示词、`session/request_permission`（含 `skip` 模式）及运行期告警三处统一阻断，将调度权完全交回 DSH。
- 为什么不直接注册成 DSH job：job registry 的 `running + stopping` 上限与 bash 后台任务共享（默认 10），每次结算还会通知 owner（这里是 agy），会注入 agy 从未发起的「后台任务完成」。agy 一轮可起 10+ 子代理，注册会撞 `JOB_LIMIT_REACHED` 并污染模型上下文；因此只复用观感，不共用账本。

## 2. 不变式

- **增量 tail、UTF-8 跨块安全与续接历史隔离**：每个子代理（以及父对话自身日志 `pollParentTranscript()`）记录 `offset` / `rest` 与 `StringDecoder('utf8')`，按实际 `bytesRead` 切片解码，防止多字节中文在 500ms 轮询边界被截断成乱码或混入未初始化内存。当续接已有会话（无论 `initialConversationId` 在 `start()` 时已就绪还是通过 `setConversationId()` 滞后到达）时，`baselineExisting()` 将父对话日志、既有子代理描述符与 `transcript.jsonl` 基线定在当前状态与末尾字节（EOF），**绝不把历史 `SUBAGENT_STATE_ALIVE` 或历史 `SYSTEM_MESSAGE` 报错残留误报为本轮事件或重复触发切号**；本轮新产生的文件或追加的新行正常从新增处发出。
- **状态一致性与子代理配额信号来源校验**：仅当描述符 `state` 为空或 `SUBAGENT_STATE_ALIVE` 时才宣告「已启动协同专员」；若首次发现已是非活跃态（如 `SUBAGENT_STATE_KILLED`），改发「未保持运行」且不误报启动。运行中若描述符转为终止态或 `transcript.jsonl` 记录 `ERROR`/`CANCELED`/`FAILED`，立即发出对应「已停止」/「执行异常/中止」状态提示并停止继续轮询该子代理。识别子代理硬配额耗尽并回调 `onQuotaExhausted` 时**必须满足严格来源约束**（仅限父日志 `source === 'SYSTEM' && type === 'SYSTEM_MESSAGE'` 中的 `The subagent ... encountered an error`，或子代理 `ERROR`/`FAILED` 步中非 `Command exited with code` 的权威配额信号），且忽略 ≤30s `RATE_LIMIT_EXCEEDED` 突发与 `TOS_VIOLATION`；`CANCELED` 工具状态在解析与 `EventMapper`/`ToolWatchdog` 中按失败收口，不悬空。
- **去重**：`seenStepKeys` 按 `subagent-<cid>-<stepIdx>-tc-<i>` 与状态键去重；`polling` 标志阻止 tick 重叠。
- **诚实失败**：`noteFailure()` 忽略「行写一半 / 文件轮转 / 权限」这类正常抖动，其余错误进 run logger，不允许空 `catch` 吞掉代码 bug。
- **生命周期**：`stop()` 清 timer 并置 `active=false`；`poll()` 在 `!active` 时立即返回。

## 3. 测试锚点

- `test/features/subagent/subagent-tracker.test.ts`：新子代理从头完整读取、续接已有会话（含 `setConversationId()` 延迟传入 `cid`）不重放旧 `SUBAGENT_STATE_ALIVE` 且追加新行实时产出、初始即终止不误报启动、状态由 ALIVE 转为 KILLED 及时停止通知、`transcript.jsonl` `status: ERROR` 显式上报、`stop()` 后不泄漏事件。
- `test/features/quota/quota-failover-alignment.test.ts`：子代理 `ERROR` 与父日志 `SYSTEM_MESSAGE` 硬配额回调 `onQuotaExhausted`、≤30s `RATE_LIMIT_EXCEEDED` 与普通命令退出不误触发、续接会话基线不重放历史 `SYSTEM_MESSAGE`、`AgyAdapter` 实时冷却切号并 `kill('quota')` 触发重放。
- `test/provider/mapper.test.ts`：`CANCELED` 工具步骤转化为错误并正常切出卡片。

## 续接扫描与 DSH 上下文消息（`src/provider/continuation.ts`, issue #138）

DSH 会在工具结果之后追加**宿主生成**的上下文消息。各生产者的 `source.kind` 是它自己的名字（`time-context`、`agent-instructions`、`skill-catalog`、`runtime-context`、`model-selection`、`plugin:<name>` …），`form` 可为 `snapshot` / `instructions` / `notice` / `catalog` / `recall`——**dsh-llm 没有统一的 `plugin` kind**。

- `detectContinuation()` 的跳过条件必须复用 `isSyntheticHarnessMessage()`，不能只匹配 `plugin` + `snapshot`：否则 `time-context`（工具步骤间隔 >10 分钟）、`agent-instructions`（AGENTS.md 被改写）、`plugin:<name>`（记忆类插件）都会被当成用户插话，导致**中止正在运行的 agy run** 并注入「不要继续」。
- 边界仍必须严格：真实用户文本（无 `source` 或 `kind === 'user'`）、其他 provider 的工具结果、以及任何未知形态都会**终止**扫描——跨过它们去重放会为错误的请求续接旧 run。
- 既有约定保持不变：`kind: 'plugin'` 且 `form` 为 `instructions` / `notice` / `relay` / `recall` 的**带文本**消息仍视为携带新指令，不跳过。
- 锚点：`test/provider/adapter-*.test.ts` 的 `detectContinuation permits only trailing plugin snapshots…`（旧约定）与 `issue #138: DSH context messages never make a tool continuation look like a user steer`（新增三类上下文）。

## 后台任务可见性与「中断」判定的真实性（PR #155）

- **实时可见**：转后台的 `run_command` 任务日志（`.system_generated/tasks/*.log`）与完成/取消通知（`.system_generated/messages/{,undelivered/}*.json`）必须被增量跟随，而不是等到回合结束；ACP 运行同样要启用 tracker（`runAcpAttempt` 曾漏配）。跟随实现需满足：UTF-8 多字节安全、单次读取有界、续跑时以 EOF 为基线（避免重放历史）、消息按 id 去重、`stop()` 做最终同步 flush。
- **中断横幅只对真正被中断的回合**：前一轮**已产出可消费结果**（`hasConsumableResult`）时，收尾超过 1.5 秒只是正常 shutdown，**不得**设置 `binding.interrupted` 或注入「上一轮被中断」文案——否则会对一个已经作答的回合说谎，并污染下一轮的上下文。
- **轮内插话（`next-step` steer）保序兼顾**：当 `liveRun` 仍在同一回合内跑工具（`binding.interrupted !== true` 且最近一个非 `tool-call` 助手回复之后存在 ≥2 条真人用户消息）时，抢占必须先 `activeRuns.supersede()` 再取消旧进程、不置 `binding.interrupted = true`、注入 `MID_TURN_STEER_NOTICE` 而非 `INTERRUPTION_NOTICE`（「不要继续未完成工作」），并在 `buildChatPromptText()` 中保留本回合全部未解决用户消息（排除手动 Stop 或任务整段替换）。锚点：`test/provider/mid-turn-steer.test.ts`。
- **ACP 原生插话优先（`src/host/native-steer.ts`、`src/features/acp/steer.ts`）**：agy 允许在回合运行中再发一条 `session/prompt`，新消息并入当前回合，正在执行的工具不中断；此时**第一条请求会立即以 `end_turn` 返回，真正的结局落在最新一条请求上**，因此只有最新请求可以结束 DSH 回合。`next-step` 插话到达时先走 `steerLiveRun()`，成功则从 `lastCutIndex + 1` 继续消费同一条录制流，不取消、不新开 attempt，并把 `input.messages` 推进到含插话的消息列表（否则下一轮会重发）。以下情况返回 false 并退回上一条的取消重跑：非 ACP、换模型或账号、刚发生压缩、带附件、以 agy 斜杠命令开头、尾部含 `agytc-bridge-*` 结果、agy 拒绝或 3 秒内未接管。锚点：`test/features/acp/acp-native-steer.test.ts`、`test/host/native-steer.test.ts`。
- 锚点：`test/features/background/background-task-visibility.test.ts`（371 行：跟随、去重、续跑基线、可消费结果不标中断）。

## 跨轮后台唤醒（PR #164，取代 #156）

回合结束后，agy 的后台工作（`schedule` 定时器、游离任务/子代理、持久 ACP 更新）可能才完成。唤醒机制会把空闲会话重新拉起来，与原生 `agy` / DSH 定时行为保持一致。

- **默认 `backgroundWakeup: true`**：开箱即启用跨回合唤醒与定时回执，可通过设置页 / `/agy wakeup off` / `DSH_AGY_BACKGROUND_WAKEUP=0` 关闭。
- 护栏（缺一不可）：30 分钟 TTL（任务/子代理/ACP 观察；一次性 `schedule` 定时器不被 TTL 截断，按真实延迟分段计时，最长 366 天）、每会话在两次真人回合之间最多 12 次唤醒、归档会话跳过、活跃 run 阻止唤醒、消息 id 去重、忽略语言服务器重启通知（否则已死的 CLI 子代理会造成重试循环）。
- 判定「空闲」与真正 `followup()` 之间存在竞态窗口，注入策略需保证不与用户正在进行的回合交错。
- 锚点：`test/features/background/background-followup-wakeup.test.ts` 等三片的用例。
