# 重构待办（临界模块）

`npm run lint:budget` 的上限是 **每文件 600 行**。下面这些模块长期贴着上限：每次新增行为都要靠**删注释**腾出空间，这是职责过多的信号，而不是"还差几行"。

维护规则：
- 新增功能若让任一文件超过上限 → **不要加 ratchet 豁免**，先把一处**无状态职责**抽成独立模块。
- 抽取顺序按"纯函数 → 无状态分支 → 有状态协作"进行，避免一次动多个概念。
- 每次抽取后 `check`/`lint:budget`/`build`/`test` 必须全绿，行为不变（已有测试即回归网）。

## 2026-12-03 扫描（428 模块 / 79,507 行 / 0 环 / 0 方向违规；测试 247 文件 / 59,543 行）

- 门禁：`check` / `lint:arch` / `lint:budget` / `build` 全绿；串行全量 **2242 项，2240 pass，2 skipped**。
- 模块：无 >600 行；最高 `features/acp/run-attempt.ts` 582、`provider/attempt.ts` 575、`index.ts` 569、`provider/mapper/event-mapper.ts` 568。
- 唯一发现：`media-route` 的四斜杠 `file:////C:/…` 在 Windows 返回 null（Linux CI 覆盖不到）→ 已修复并随 0.6.128 发布。
- 结论：除上述修复外无高 ROI 低风险重构债项；本轮不做结构性改动。下次扫描 2026-12-08。

## 2026-11-24 扫描（342 模块 / 67,894 行 / 0 环 / 0 方向违规）

| 模块 | 行数（抽取前） | 可抽出的职责 | 状态 |
| --- | --- | --- | --- |
| `src/provider/prompt-text.ts` | 599 | 纯文本预算工具族已稳定；新增职责应另起模块（#221 的 `protectTrailingRequest` 已另起 `live-last-request.ts`） | 待办（勿再往里加） |
| `src/provider/mapper/event-mapper.ts` | 599 | `formatRunningToolFallback`（纯函数） | **已抽出** → `running-tool-fallback.ts`（575 行） |
| `src/features/translation/service.ts` | 599 | 4 个纯 helper（错误映射 / 空结果 / 模型名比较） | **已抽出** → `translation/helpers.ts`（567 行） |
| `src/features/subagent/tracker.ts` | 599 | 日志尾部跟随与状态机可分离 | 待办 |
| `src/features/background/watcher.ts` | 599 | 定时器调度与唤醒判定可分离 | 待办 |
| `src/features/acp/pool.ts` | 599 | 驱逐策略（`shouldEvict` 一族）可独立 | 待办 |
| `src/features/acp/client.ts` | 599 | JSON-RPC 帧收发可独立 | 待办 |
| `src/client/sections/AccountsPanel.ts` | 599 | 配额条 / 模型子列表渲染可分离 | 待办 |
| `src/host/adapter.ts` | 598 | 绑定（binding）读写可独立 | 待办 |
| `src/domain/credentials/slot.ts` | 598 | 平台差异分支可独立 | 待办 |

**为什么记下来而不是一次全抽**：这几处分别属于 ACP、凭证、宿主调度三条高风险链路；一次性大改会让回归范围失控。按上表逐个推进，每次只动一个概念。

## 2026-12-01 模型清单漂移：agy 1.5.21（留待人工确认，未改动）

`npm run lineup:check` 在 agy 1.5.21 上报告 **`DEFAULT_FALLBACK_MODELS` 与 `agy models` 漂移**（v0.6.120 只跟了 3.8 Flash 的退役）：

- 仍提供、但 1.5.21 不再列出：`gemini-4-argon-{low,medium,high}`、`gemini-3.8-flash-*`、`gemini-3.7-flash-*`、`gemini-3.6-flash-*`、`gemini-3.1-pro-*`、`claude-opus-5-5-*`、`claude-sonnet-5-5-*`
- 1.5.21 新列出、清单未提供：`gemini-4-hydrogen-xhigh`、`gemini-pro-orchestrator-neon`、`gemini-pro-orchestrator-argon`

**为什么没有照单全收**——证据指向"可见范围变化"而非"全局退役"：

1. agy 1.5.21 于 2026-12-01 16:21 才安装，**没有内嵌版本说明**；其历史说明里模型是否出现**一直取决于登录身份与账号类型**（"Claude 只在项目可用时出现"、"Argon 在 `GEMINI_API_KEY` 下不显示"）。
2. 同一台机器上，运行中的宿主用 **1.5.20** 发现的清单**仍含 Claude 两个模型**。
3. 1.5.20 → 1.5.21 之间 **Claude、Argon、全部 3.x Flash、3.1 Pro 同时消失**，四大家族一次性下线却不见于任何发布说明。

若把这份清单当成真相写进兜底数组，会**删掉用户仍能使用的模型**，属于高风险；按规则留待人工确认。影响面有限：该数组只在**未登录 / 离线**、发现无法运行时才被读取。

**如何确认（给维护者）**：在另一台已登录其它账号的机器上跑 `agy models | cut -f1 | sort`，与本机结果对比——
- 两边一致且都不含 Claude/Argon ⇒ 是全局退役，按本节的差异清单更新 `src/common/model-lineup.ts`，并补一条 `lineup:check` 的同步断言；
- 另一台机器仍列出 Claude/Argon ⇒ 是账号可见范围，**不要**改清单；把 `lineup:check` 改成只在 CI 的固定夹具上比对，避免被本机账号状态误导。

## 2026-12-02 五日体检（origin/main @ 0.6.125）

**结论：无高 ROI、低风险的重构债项。本轮只记录，不为重构发版。** 唯一落地的改动是一处文档漂移（见末尾）。

### 规模与结构

| 指标 | 11-28 | 12-02 | 说明 |
| --- | --- | --- | --- |
| 模块 | 402 | **425** | +23 |
| 源码行 | 77,889 | **84,177** | +8% |
| 测试行 | 57,778 | **65,491** | +13%，快于源码 |
| 贴线文件（≥580 行） | 18 | **19** | 增速放缓，但 `run-attempt.ts`、`admin.ts` 仍停在 599 |
| 依赖环 / 方向违规 | 0 / 0 | **0 / 0** | — |

新增两条分层规则（`domain` 只能引用 `common/*`；`runtime` 只能引用 `common/*` 与 `domain/*`）。**已用三种违规探针验证规则确实生效**（domain→host、runtime→host、domain→features 均被拒）。注意：`node:` 内建模块不在依赖图里，所以"domain 引用 `node:os`"不会被这条规则拦——那是打包关注点，不是分层。

### 覆盖率

| 指标 | 11-28 | 12-02 | 阈值 |
| --- | --- | --- | --- |
| 行 | 90.90 | **90.97** | 85 |
| 分支 | 81.52 | **81.43** | 80 |
| 函数 | 82.71 | **82.95** | 80 |

期间新增 6,300 行源码而覆盖率持平——新代码带着测试进来。**最薄弱的模块几乎全是客户端**（`useAccounts` 39%、`useAuthFlow` 52%、`mermaid-loader` 26%、`markdown` 58%、`btw-command` 32%）：React 组件与渲染器需要真实 DOM，jsdom 覆盖有限，是结构性原因而非新债。宿主侧上轮已补（`process-table.ts` 25% → 82%）。

**跑法提醒（再次）**：覆盖率必须 `build` 之后跑，否则 5 个客户端套件与 `bridge.mjs` 测试因 `dist/` 缺失而假失败。

### 性能与内存

- 同步 IO 分布与 11-28 一致，无新热点（`ecosystem/inventory`、`media-transcode`、`brain-poll` 仍居前，均为启动 / 后台路径）。
- 逐个核对了全部模块级 `Map` / `Set`：**全部有界**。本轮专门确认了 `probeCache`（上限 512）、`gitRootCache`（有上限）、`context-window.windows`（按模型名累积，数量有限）。

### 一致性：发现并修正 1 处文档漂移

`respectExternalSignIn` 的默认值在 v0.6.124 从 `false` 翻为 `true`，但 `docs/CONFIGURATION.md` 仍写 `false`——用户照文档会得出**相反**的行为预期。**版本说明里也没有提到这次默认值变更。**

已修正文档，并新增 `test/common/config-docs-consistency.test.ts`：把 `CONFIGURATION.md` 里每个带环境变量的默认值与 `defaultConfig()` 比对，防止再漂移。比对器理解两种合法写法（平台相关默认值 `` `true` on Windows, `false` elsewhere ``；字符串用单引号），只对真实漂移报错。

### 下一步（供参考，不急）

- `run-attempt.ts` 与 `admin.ts` 停在 599：下次动它们时先抽一块，别删注释。
- 客户端覆盖率：若要提升，需要 Playwright 级的真实浏览器测试，投入较大，建议只在改到对应组件时补。

## 2026-11-30 覆盖率基线（origin/main @ 0.6.119）

`npm run test:coverage` 的阈值是**行 85 / 分支 80 / 函数 80**。实测：

| 指标 | 值 | 阈值 |
| --- | --- | --- |
| 行 | **90.90%** | 85 ✔ |
| 分支 | **81.52%** | 80 ✔ |
| 函数 | **82.71%** | 80 ✔ |

2110 例测试，本地仅 `test/features/btw/btw.test.ts` 失败（本地 node_modules 里 `@deepseek-ai/dsh-llm` 缺 `CallId` 导出，非仓库问题；CI 同提交为绿）。

**跑法很重要**：CI 是 `build` → `test:coverage`。覆盖率命令**单独跑会假失败**——5 个客户端套件与 `bridge.mjs` 测试会 `ENOENT`/`MODULE_NOT_FOUND`，因为 `dist/` 被 git 忽略。先 `npm run build` 再跑，或直接以 CI 为准。

**覆盖薄弱处**（下次体检的候选，按缺口排序）：

| 模块 | 行 | 分支 | 函数 |
| --- | --- | --- | --- |
| ~~`runtime/agy/process-table.ts`~~ | ~~38.46~~ → **78.11** | 81.03 | ~~25.00~~ → **81.82** |
| `transport/http/routes/btw.ts` | 38.66 | 34.15 | 76.47 |
| `transport/http/routes/tool-seats.ts` | 65.00 | 100.00 | **33.33** |
| `runtime/agy/db/reader.ts` | 84.94 | 63.49 | 100.00 |
| `runtime/agy/keychain.ts` | 81.55 | 84.00 | 83.33 |

`process-table.ts` 是进程表读取器，#229 那轮刚改过它的异步路径（孤儿进程扫描），25% 的函数覆盖意味着"按快照杀进程"的边界大多没有测试。

**已补（2026-12-01，`test/runtime/process-table.test.ts`）**：两个平台解析器（ps 行 / ConvertTo-Json 的单个与数组两种形态、坏行与不可信字段的处理）、同步与异步读取器（真实 `ps`，断言含本进程、永不抛错）、`pidAlive` 的非法 pid 拒判，以及**`terminatePid` 的 SIGKILL 升级**（用真实子进程忽略 SIGTERM，验证 agy 那种"忽略 SIGTERM 数分钟"的情况最终会被杀掉）。函数覆盖 25% → 82%，行 38% → 78%。剩余未覆盖的集中在 Windows 专用分支（`winProcessArgs`、`powershell` 调用、`/T /F` 那条），本机无法执行。


## 2026-11-28 扫描（402 模块 / 77,889 行 / 0 环 / 0 方向违规；测试 216 文件 / 57,778 行）

四天相对 11-24：+59 模块、+15% 源码；**贴上限（≥580 行）的文件从 9 个变成 18 个**，其中 4 个正好停在 599：`host/services.ts`、`host/recording.ts`、`features/background/watcher.ts`、`client/sections/AccountsPanel.ts`。增长本身是健康的（新职责基本都开了新模块：provider +13、host +8、acp +6、common +6），要盯的是"往同一批大文件里继续加"的趋势——这几天两侧各撞了三次预算。

**已抽出**：`provider/prompt.ts` 596 → 420（`prompt-binding.ts`、`live-last-request.ts`、`stale-model-bindings.ts`）；`mapper/event-mapper.ts` 599 → 582；`provider/prompt-text.ts` 650 → 583。

**结构性排查（本次新增的三类检查，结论供后续复用）**：

| 检查 | 结果 | 处置 |
| --- | --- | --- |
| 模块级 `Map` / `Set` 是否有上限（31 处） | 宿主侧全部有界（账本 8 会话 / 16 次运行 / 8 会话缓存等）；**客户端工具卡片席位缓存无上限**（按运行累加，宿主只留 16 次） | **已修**（`client/orchestration/seats.ts` 限 16，按需重取）。`client/reasoning.ts` 的 `handledTurns`、`client/btw.ts` 的 `sessionStore` 随回合 / 会话增长但条目很小，暂不动 |
| 空 `catch {}`（454 处）中"写路径静默失败" | 跟在写入后的空 catch 全部是副写入：凭据备份、目录缓存落盘、临时文件清理、`.last-good` 备份；主持久化路径不在其中 | 无需处理；保留此检查法 |
| 定时任务里的同步读盘 | `features/background/brain-poll.ts` 有 15 处 `*Sync` 读盘且被轮询调用；每次只读几个小文件，量级远小于 #229 修掉的 950ms 孤儿扫描 | 下次动该模块时改为异步 fs（`media-transcode.ts` 23 处同步读盘同理，先量再改） |

**下一批抽取候选**（按"纯函数 → 无状态分支 → 有状态协作"）：

| 模块 | 行数 | 可抽出的职责 |
| --- | --- | --- |
| `src/host/recording.ts` | 599 → **495** | 镜像调用 ID 的编解码早已在 `recording-helpers.ts`（本条原记录过时）；真正贴着上限的是类代码——`RunRegistry`（跨运行的登记 / 固定 / 淘汰）已整体移入 `run-registry.ts`，与 `RunRecording`（单次运行的事件日志）分为两个职责。引用方直接从新模块导入（25 个文件），不再导出，避免成环 |
| `src/host/services.ts` | 599 | 组合根只留装配；`isXxxAvailable` 一类的探测函数集中到 `host/service-probes.ts` |
| `src/features/background/watcher.ts` | 599 | 定时器调度与唤醒判定分离（与 #225 的 schedule release 相邻，等其稳定后再动） |
| ~~`src/client/sections/AccountsPanel.ts`~~ | 599 → **449** | 按钮/子模型/行内编辑器已抽入 `AccountCardParts.ts` |

## 2026-11-25 测试树与样式表

| 动作 | 结果 |
| --- | --- |
| 测试按领域分层 | 162 个平铺文件 → `test/<layer>/` + `test/features/<sub>/`（镜像 `src/` 分层），路径计算收敛到 `test/helpers/paths.ts`（此前 `../..` 手数层数，移动文件即炸 85 个用例） |
| 大测试文件切分 | `adapter` 2910→7 文件、`http-contract` 2060→10 文件、`quota` 1951→7 文件；共享夹具各自收敛到一个 helper，用例数与断言逐字节保留 |
| `global-css.ts` 拆出浮层样式 | 603 → 546 行：`.agy-modal-*` / `html.agy-modal-open` / `html.agy-scrolling` 迁到 `src/client/modal-css.ts`，以 `${MODAL_CSS}` 组合在 `GLOBAL_CSS` 开头（保证手机端 media 覆盖仍在后面生效） |

**仍在临界线上**：`src/client/sections/AccountsPanel.ts` 599 行（预算 600）。下次动它之前先抽 `dotColor` / 卡片头部渲染，不要再靠删注释腾空间。

## 2026-11-25 增量（区间修复顺带抽取）

- `adapter` 的一次性告警门 → `src/provider/warn-once.ts`；steer/lifecycle 判定（`promptIdentity` / `hasNewHumanTask`）→ `src/provider/prompt-identity.ts`（#205）。
- ACP 首事件门限与单行格式化 → `src/features/acp/turn-format.ts`；编排器设置落盘与空闲进程回收策略 → `src/features/acp/orchestrator-prep.ts`（#204）。
- `go-keyring` 信封 → `src/common/go-keyring.ts`（`domain/` 不再 import `runtime/`）；`settings.json` 原子合并 → `src/runtime/agy/settings-sync.ts`（#203/#204）。
- 结果：`adapter` 599、`run-attempt` 597、`prompt-text` 597、`pool` 598（均 < 600，无 ratchet）。


## 重复实现（比体积更该处理）

- **`delay(ms[, signal])` 在 13 个文件里各写一遍**（`host/models`、`host/services`、`quota/freshness`、`acp/pool`、`acp/run-attempt`、`warmup/schedule`、`provider/mapper/event-mapper`、`provider/retry-policy`、`provider/failover-budget`、`common/pool-types`、`domain/quota/identity`、`client/mermaid-render`、`translation/service`）。多数是 `new Promise(r => setTimeout(r, ms))`，但**并非全部等价**（部分带 `AbortSignal` 且 abort 后 resolve 而非 reject）。
  - 收敛到 `src/common/async.ts` 的正确做法：先逐个确认语义（是否接受 signal、abort 后 resolve/reject、`ms <= 0` 是否立即返回），再统一；**不要**一次性替换成"最像的那个"。
  - 优先级：中。属于一致性收益，不是缺陷。

## 2026-11-27 新增

- `src/provider/prompt.ts`（596 → 578 → **420**）：先抽出 `clearStaleFamilyModelBindings` → `stale-model-bindings.ts`，随后把绑定解析整体抽成 `prompt-binding.ts`（`resolvePromptBinding` / `ResolveBindingInput` / `ResolvedPromptBinding`，以及计划依赖契约 `PromptPlanDeps`、`ActiveRunView`——后者由 `prompt.ts` 再导出，依赖只朝一个方向，避免成环）。提示词组装与绑定生命周期自此是两个模块。
- 教训（本轮连踩两次）：`prompt.ts` 与 `prompt-text.ts` 都贴在 599/596 行，**往这两个文件里加任何逻辑之前先看行数**，新职责直接另起模块。
