# agy 上下文预算（发给 agy 的每一样东西）

> 维度：**上下文预算 / 提示词组装**。只回答这一件事：每一次 `agy` 调用到底发了什么、各自的上限是多少、按什么原则取舍。

## 1. 四条投递路径

`plugin:dsh-interconnect` 的 `notice` 和 `session-message` 的 `relay` 是代理来信，不是人工输入。普通提示、同轮介入与历史重建保留来信和发送方，以非授权的引用文本传递。来信不得改写目标、审批或计划状态，也不能被 `userSourceKinds` 通配符提升为用户消息。

| 路径 | 触发条件 | 发什么 | 上限 |
| --- | --- | --- | --- |
| 正常回合（已绑定会话） | `sessions.json` 命中当前目标 | 仅**这一轮的新输入** + 未发送过的图片引用 | 单条消息 agy 硬限 192,000 B，按 promptMaxBytes 控制，默认 150,000 B |
| 首次接触 / 换号 / 换模型 / 压缩后重播种 | `binding === undefined` 且有历史 | **整段历史摘要**（`buildDigest` + 历史附件按时间线原位附路径）；≤ `contextTransferFileAboveBytes`（默认 150,000 B，且留足 live request 余量）时**全量内联**，超限时走**尾内联 + 头落盘 `.md`**（近期对话直接内联，仅更早溢出段落落盘） | `contextTransferMaxChars` 660,000；内联阈值 `contextTransferFileAboveBytes` 150,000；`.md` 侧 `contextTransferFileMaxBytes` 2,000,000 |
| 中途与别的模型聊过 / A→B→A 切回旧号（外来跨度） | 绑定存在，但水位之后有 foreign assistant 回合 | 仅**外来那段**增量摘要 + 该跨度内历史附件原位路径，与首次接触共用同一套内联优先 / 尾内联+头落盘通道 | `contextTransferMaxChars` 660,000；内联阈值 150,000；`.md` 侧 `contextTransferFileMaxBytes` 2,000,000 |
| 翻译 / 压缩等辅助调用 | `purpose:'translation'` 等 | 一句指令 + 目标文本，逐块 | `translateMaxChars` 8,000/块；`compaction` 经 `buildCompactionPrompt` 先扣除收尾预算、过滤 `system`/合成消息、工具输出走 8:2 `elideMiddle`、锚定首条人类需求 + 最新回合，严格保证总字节 ≤ `promptMaxBytes`（默认 150,000 B）不截尾 |

两条 agy 硬约束决定了装配顺序与内联/落盘边界：
- 单条 `USER_INPUT` 消息按 **192,000 B 从尾部截断**（2026-11-25 实测 agy 1.5.15：连 ACP `embeddedContext` 的 `resource` 块同样在 192 KB 处截断，无法绕过此上限），所以 live request 必须放在**历史摘要之前**（`wrapLiveRequest`），摘要排在其后，且总内联预算严格扣除 `liveRequestBytes` 以守住 `promptMaxBytes`（默认 150,000 B）。
- 开启 forwardSystemPrompt 时，系统指令和生产者快照位于请求之前。先按 UTF-8 字节预留完整请求与 2,000 B 包装空间，再为前缀分配预算。超长 PTC 声明优先写入只读文件，续接同一会话时仅发送已确认水印之后的变化。
- `skill-catalog` 是 DSH `skill` 工具的配套目录。仅非辅助请求获得逆向 MCP 桥接租约，且按 scope 和 allowlist 投影后仍有原名精确为 `skill` 的工具时，才转发最后一份完整目录。关闭 `forwardSystemPrompt` 时也只为该工具转发目录，不附带宿主系统提示或其他快照。转发结构化 `<available_skills>` 前，会按工作区目录（含附加目录并上溯至 `.git` 根）扫描 AGY 原生已发现的 `.agents/.agent/_agents/_agent/skills/*/SKILL.md` 名称并去重，避免项目技能在 AGY `<skills>` 与 DSH `<available_skills>` 中双重注入（全部去重后省略整块目录）。目录只允许内联，禁止写入 context-transfer。先预留当前请求，再依次外置大 SDK 块、普通快照、大段静态指令。空间仍不足时按 UTF-8 字节缩短各条描述，再退到精确名称清单。连所有名称都放不下时，本轮省略目录。仅处理结构化 `<available_skills>` 顶层条目，折行和缩进子列表归属上一条描述。`cloakSystemPrompt` 只逐行处理该结构的描述，保留精确名称。旧版无结构目录完整发送时保持原文。只有实际渲染的完整目录内联并且请求成功后，才在 `sentSnapshotHashes` 记录对应哈希。旧版可能只发过文件路径，升级后首次需要重新内联。压缩或省略的目录会在下一轮重试。无论桥接状态、目录位置或 `form` 如何，目录始终属于合成消息，不能充当任务、翻译原文或打断续跑。
- **DSH 多文件夹工作区目录（v0.4.0-alpha.1+）**：当未手动锁定 `workspaceRoot` 且非中性辅助调用时，从 DSH `workspaceRegistry.environments`（优先会话日志最新 `environment/change`，回退 `resolveBySession`）及最新 `runtime-context` 的 `session-environment:other-directories` 段解析当前会话的附加工作区目录，自动并入 `--add-dir` / ACP `additionalDirectories`（并受 `sessionFingerprint` 追踪，目录变更时自动重开会话）。关闭 `forwardSystemPrompt` 时，仅在存在附加目录（或需通知已清空）时将 `Other directories of this session: [...]` 按独立快照键水印透传一次，不附带其他宿主提示或快照。
- **系统提示是增量协议，必须整段折叠**：`@deepseek-ai/dsh-system-prompt` 首条 `role:'system'` 携带完整提示，之后只在切模型/改 section 时追加**增量补丁**（一段 supersession 通知 + 变更内容），只有全量重建才带 `source.reset === true`。因此 `systemDelta()` 在宿主未给 `options.system`（循环构造的请求一律如此）时必须用 `collectEffectiveSystem()` 折叠**全部** system 消息（遇 `reset` 清空重来），不能取 `findLast`——否则中途切模型后只剩补丁，主系统提示整体丢失（issue #261）。显式传入的 `options.system` 仍然优先。
- `agy` 的 `read_file` 单次硬限 **46,080 B**：过早将 55 KB–150 KB 的历史全量甩进 `.md` 文件会导致新会话首轮零上下文、读盘被截断后漏读后半段。因此默认内联阈值提升至 **150,000 B**；超限时采用**尾内联（`[RECENT CONVERSATION]`）+ 头落盘（`[conversation so far]` `.md`）**的零重复切分，确保最新对话始终直接在上下文中。
- 提示、工具列举与原生子代理审批共用当步工具映射，空租约不得从旧请求恢复工具。`host-only` 保留按原权限使用 AGY 工作区读工具，缺席或被拒的操作不得绕过限制。目录仅表示本步宣告了工具，不代表获批。会话级 ACP 降级到 CLI 时重建提示与回执，不继承 ACP 服务。适配器标注的传输文件使用 AGY 内置 `read_file` 或 `view_file` 读取指定路径。禁止浏览相邻文件或绕过工作区权限拒绝。
- 历史和提示溢写到 `<state>/context-transfer/<会话哈希>/<内容哈希>.md`。会话目录名取 `SHA-256(sessionKey)` 的前 16 个十六进制字符。同会话相同正文复用确定性路径，避免误触发 steer。CLI 首发、续接和续期仅向 `--add-dir` 添加当前会话的传输子目录。允许配置根链接至外盘目录，按规范根与会话目录身份核对回执。根内拒绝子链接，独占创建、只读发布、按已核验的文件句柄续期。自动清扫在每个进程内按规范根合并并发，间隔 15 分钟，仅处理超过 24 小时的适配器归档（含旧版平铺散列文件）及空会话目录，跳过链接与未知条目。显式指定时间的离线维护兼容旧私有目录的嵌套 Markdown。
- ACP 常驻进程启动时尚未确定会话，仍预挂载 `<state>/context-transfer` 与 `<state>/media` 父目录。媒体目录配置不变。路由提示只约束模型行为，ACP 父目录挂载不提供会话间的文件系统隔离。
- 压缩提示词（`buildCompactionPrompt`）同样先把固定的 `<conversation_history>` 闭合标签与「严禁调用工具」尾注从 `promptMaxBytes` 中扣出，再填充锚点与最新回合，确保闭合指令永不被 `buildSpawnArgs` 截尾丢弃。

纯文本辅助调用（`session-title` / `compaction` / `translation`，以及宿主插件声明的自定义 `purpose`，如 `dsh-timeline` 的 `timeline-report`）默认在 `<state>/agy-link/aux-cwd` 这个稳定的空目录里运行（`auxNeutralWorkspace`，默认 true），且不追加 `--add-dir`：这些调用不读文件，却会因落在会话工作区而被迫加载 GEMINI.md/AGENTS.md（每次 1–2 万 token、0% 缓存）。显式配置 `workspaceRoot` 时仍以配置为准。

`dsh-llm` 只对**辅助请求**打 `purpose`，且允许生产者包通过模块增强声明自己的 purpose，所以本适配器把「未声明的 purpose」一律当作辅助调用（`isCustomAux`）：只读 plan 模式、不镜像工具、不持久化会话绑定、走中性工作区。这类调用若显式带非空 `options.system`（时间线的 Level ≥ 1 汇总把 JSON Schema / 文风放在那里），则转发该系统文本；Level 0 报告不带 `system` 且禁止工具，**不得**把主会话系统提示泄露给它。所有不持久化绑定的辅助调用（`!persistBinding`）都不读取也不改写主会话 `SessionBinding`（避免拉低主水位或按增量切片），且 `isGoalToolContinuation` / `detectContinuation` 等续跑判定对全部 `isAux` 关闭（issue #262）。

### 引用斜杠指令去活化（`defuseQuotedSlashCommands`）

`agy` print 模式会扫描整条 user 消息并展开独立出现的系统斜杠指令（例如历史或技能目录文本里的 `/goal`、`/plan`）；且 `--mode plan` 依赖 `/plan` 展开，不能全局传 `--disable-slash-commands`。因此在构造 `<conversation_history>` 与 `[conversation so far]` 历史摘要时，必须通过 `defuseQuotedSlashCommands()` 把独立的 `agy` 系统斜杠指令（`/goal`、`/plan`、`/compact`、`/schedule`、`/browser`、`/grill-me`、`/teamwork`、`/learn`、`/boost`）改写为 `/ <name>`，同时完整保留文件路径（`/plan/doc.md`、`src/goal.ts`）、URL（`https://example.com/goal`）与带连字符标识符（`/goal-123`），且不触碰 `[CURRENT REQUEST]` 里的实时人类请求。

## 2. 取舍原则（8:2）

**预算不是被"决策"吃掉的，是被"载荷"吃掉的。** 2026-11-03 实测本会话真实产物 `~/.dsh/agy-link/context-transfer/session-*.md`（691,113 B）：

| 组成 | 条数 | 字节 | 占比 |
| --- | --- | --- | --- |
| `Tool result:` | 376 | 629,839 | **91.1%** |
| `Assistant:` | 22 | 58,983 | 8.5% |
| `User:` | 10 | 1,862 | 0.3% |

工具行 p90 ≈ 3,991 B、max 40,001 B（受 `maxLineBytes` 约束）；提问与回答加起来不到 9%。因此规则是：

- **工具结果行默认掐头去尾**（`elideMiddle`，`toolLineBytes` 默认 `min(800, maxLineBytes)`）：保留开头（命令/调用上下文）+ `…[elided NB]…` + 结尾（退出码、结论、报错）。同一份文件按此规则测算 **691 KB → ~236 KB（−66%）**；`toolLineBytes: 400` 则 ~163 KB（−76%）。
- **散文永不省略**：`Assistant:` / `User:` 行只受 `maxLineBytes`（调用点传 40,000）与整体 `maxChars` 约束——线索靠它们延续。
- **最新任务行保留**（`includeTaskLine`，自动模式默认 true）：任何截断都从**最旧**的行开始丢。

## 3. 多模态附件（图片 / PDF / 音频 / 视频）与水位纪律

未发送过的媒体引用按水位去重后随回合投递（`collectUnsentMediaRefs` / `mergeSentImageIds`）；历史附件不会被重复附上，超量时按最新优先、`maxSentImageIds` 截断：

- **时间线保真（历史附件 vs 本轮附件）**：触发首次换号（`first`）或外来增量（`foreign`）摘要时，摘要跨度内的历史用户附件同样落盘到 `media/` 并记入 `sentImageIds`，但以客观路径注释（`[earlier <kind> attachment: ...]`）**原位写回对应历史 `User:` 行**，不作为当前轮 `inlineImages` 塞入 ACP，避免新账号把早期参考图误判为本轮新指令；只有本轮 `trailingUser` 新发附件才附于当前请求与 ACP `inlineImages`。
- **借用 sessionId 的一次性调用不得污染主会话（issue #275）**：第三方插件（如 `@xia-sc/dsh-git` 生成 commit message）会带上主会话 `sessionId`，但只发**一条手搓消息**（无 `id`、无 `source`——而循环构造的每条消息都带这两者）。这类调用既不能续用主会话的 `conversationId`（会把 diff 灌进主会话，还可能因超限 403），也不能写回绑定。识别条件刻意很窄：`messages.length === 1` + 唯一消息是 `user` 且 `id`/`source` 皆缺 + 既有水位至少是本轮条数的 4 倍。命中时只**临时忽略**绑定（返回 `binding: undefined` 且不删除存储），并把 `persistBinding` 降为 false，因此既不会覆盖 `sessions.json`，也不会在后续写入里落地。**不要**把 `options.system` 当作判别信号——合法 chat 回合同样会带它（见 `test/provider/system-budget.test.ts`）。
- **压缩判定必须有压缩产物**：真正的压缩一定会留下摘要/检查点，即至少一条非 `user` 消息，或一条含 `<compacted-summary>` 的消息。只有用户消息的列表永远不算压缩证据（否则一条借用 sessionId 的 diff 请求就会删掉主绑定并画出压缩卡片，issue #275）。
- **压缩检测不能只看消息条数（issue #286）**：DSH 会**原地裁剪工具结果**（`compaction/prune`，条数不变）或只替换一小段前缀（1–19 条 / 250 条，远低于 20%），条数水位因此完全看不见这类压缩，下一回合会继续续用 40 万 token 的旧 `conversationId`。`detectCompaction` 因此有三个并列信号：① 摘要/检查点产物身份轮换（`lastCompactionKey` = 最新 `source.kind === 'compact-checkpoint'` 或行首 `<compacted-summary>...</compacted-summary>` 消息的 `id:长度`，**排除一切 `tool` / `tool-result` 消息、正文散文与 Markdown fenced code block 示例提及**，避免 `read_file` 读取 `context-transfer/*.md` 触发假压缩自循环；同时 `buildDigest` / `buildCompactionPrompt` 将历史 `<compacted-summary>` 标签中性化为 `[compacted-summary]`）；② 表面字符数显著收缩（`lastSurfaceChars` 为全部消息文本含 `tool-result` 的总长，需同时满足 ≥4000 字符基线、绝对减少 ≥400 字符、相对下降 >8%——小样本抖动不算，`#273` 的「12 条掉 1 条不是压缩」仍成立）；③ 原有条数跌幅分支（≤4 条、>20%、≤10 条掉 2 条以上）。仅因②触发原地修剪（`!keyRotated && !countDropped`）时，`items` 为 `0` 且不回溯抓取旧检查点摘要。三个水位由 `bindingWatermarks()` 在三个写入点（成功、中断、失败）统一落盘（`persistInterimAcpBinding` 同步保留既有 `lastSurfaceChars` / `lastCompactionKey`），缺一个检测就永远不武装。
- **压缩卡片 afterTokens 估算（issue #373）**：`beforeTokens` 优先用上一轮实测 `lastInputTokens`（缺失时按消息数 × 750）；`afterTokens` 为 `estimatePromptTokens(prompt) + lastContextOverheadTokens`：前者按 ASCII ≈3.5 字符/token、非 ASCII 每 UTF-16 码元约 1 token 估算（避免 CJK/代码低估），后者仅在**新会话**（无同 `conversationId` 历史）的确认成功回合取该回合**首个**实测 step usage 计算 `inputTokens − estimatePromptTokens(prompt)`（续跑回合保留该值，避免把整段历史误当固定开销；多步回合取首步，避免工具输出撑大分母），代表 agy 系统提示 + 内置工具与 DSH MCP tool schemas 的固定开销，随绑定持久化并在成功/失败/early binding 写入时保留；无实测历史时开销按 0 计。
- **provider 切换后的 input + completion 预算是宿主/上游责任（issue #320，已知限制）**：插件只修正 agy→DSH 的单次 usage 上报；DSH 在切换 provider 时发送完整派生历史（含上游设计允许的 reasoning 回放），目标网关的 `input + completion <= window` 检查、completion 预留与切换前强制压缩由宿主/provider 适配层决定。插件不能在不破坏历史保真度的情况下自行截断 DSH 消息面。
- **跨回合修好了，回合内仍可能抖动（issue #286 机制 1，已知限制）**：一次 `RunRecording` 存活期间，插件按 `agy` 真实 transcript 上报 usage（40–53 万），DSH 的 `compaction-basic` 会据此在每个 `agy_tool` 镜像步之间反复压缩它**自己**的 15 万表面，而 `agy` 侧上下文并不会因此变小；只有 `agy` 自己到 ~50 万内部压缩才停。这是 DSH 侧「用上游上报的 usage 决定本地压缩」的策略问题，插件侧无法在不中断活动 run 的前提下重置 `agy`，因此不在插件内强行修复；跨回合的重复循环已由上面的检测消除。
- **水位只升不降（issue #273）**：`binding.lastMessageCount` 是**同一 `conversationId` 的高水位**，任何「看起来不是压缩」的收缩都不得把它下调——包括遥测/插件消息被裁剪、以及非持久化辅助调用借用主会话历史前缀。下调会永久抬高压缩检测的门槛（例：曾经 40 条压缩到 9 条的会话，若水位被改成 9，此后必须跌破 7 才可能被识别），于是一个 28 万 token 的旧 `conversationId` 会被无限续用、每回合 403。`resolvePromptBinding` 的收缩分支只保留水位；`writeSuccessBinding` / `persistBindingOnResult` 以 `max(基线, 本轮条数)` 写入，且 `conversationId` 变化时基线归零（旧会话的水位对新会话没有意义）。
- **失败水位不误前移**：`persistFailureBinding` 在已绑定会话失败且未实质消费本轮 prompt（非中途 Stop/超时中断，如 `PROCESS_EXIT` / `RATE_LIMIT` / `NETWORK`）时，必须保持原 `binding.lastMessageCount` 不前移，避免重试或切回时漏发 `foreign` 增量；若 `writeSuccessBinding` / `persistBindingOnResult` 观测到绑定水位从 `>= 5` 突降至 `<= 2`，记录 `[watermark-drop]` 诊断日志以供根因追踪。
- 支持 `image/*`（走 `view_file`）、`application/pdf`、`audio/*`（自动剥离 `; codecs=...` 参数与常见别名）、`video/*`（三者均走 `read_file`）。
- 体积上限隔离：图片受 `mediaMaxBytes`（默认 10 MiB）约束；PDF / 音频 / 视频受 `mediaMaxFileBytes`（`DSH_AGY_MEDIA_MAX_FILE_BYTES`，默认 20 MiB，对齐 `agy` 原生附件上限）约束。
- 仅含图片附件时保留精确提示 `[Please inspect the attached image(s) using view_file and assist the user.]`；含 PDF/音频/视频时使用 `[Please inspect the attached file(s) using view_file / read_file and assist the user.]`。

## 4. 测试锚点

`test/provider/adapter-*.test.ts` / `test/client/extended-ui-and-embed.test.ts` / `test/provider/context-transfer-handover.test.ts`：`buildDigest` 的字节上限与"最新回合优先"、live task 不被工具输出挤掉（issue #35）、`elideMiddle` 的字节上限与 CJK 不切断码点、工具行默认省略而散文不省略、`trimToUtf8Bytes` 不产生非法码点、PDF/音频/视频落盘与 `mediaMaxFileBytes` 截断、150 KB 全量内联 / 尾内联+头落盘零重复切分、`A→B→A` 外来增量统一通道、历史附件原位还原与本轮附件隔离、ACP `--add-dir` 预挂载、失败水位保护与 `[watermark-drop]` 诊断日志。

## 5. 已知取舍

- 只做**行内**压缩，不做语义摘要：不额外调用模型去概括历史（那会把成本和失败面翻倍）。要更省只能调 `contextTransferMaxChars`。
- `elideMiddle` 丢弃中段：当有用信息恰在中间（例如长 diff 里被改的那几行）时会丢；靠文件引用路径（agy 可自行读盘）而不是靠摘要来兜底。
- 数字随会话形态变化很大：工具密集的会话收益最大（−66% 以上），纯对话会话几乎无变化。
