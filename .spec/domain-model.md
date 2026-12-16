# 领域模型与术语（Ubiquitous Language）

本文件定义 `dsh-agy-link` 的**统一语言**：同一个概念在 host / domain / provider / client 里必须叫同一个名字。改动调度、配额、UI 之前先对齐这里；其余维度文档只补充该领域的规则，不重复定义。

## 1. 实体

| 概念 | 定义 | 代码锚点 |
| --- | --- | --- |
| **Account（账号）** | 一个 Antigravity 登录身份。`Primary` 使用系统 HOME；`Isolated` 拥有独立 HOME 与独立 token；`gemini_api_key` 模式与 `pool_fallback` L3 层使用多密钥 `GeminiKeyPool`（虚拟账号 ID `gemini_api_key` 或 `gemini_key:<keyId>`）与专属按密钥隔离的 home；`llm_gateway` / `gateway_fallback` 使用内部中转站虚拟账号 `llm_gateway`（`LLM_GATEWAY_ACCOUNT_ID`）与独立 `<stateDir>/gateway-home`。 | `ManagedAccount`、`GEMINI_KEY_ACCOUNT_ID`、`geminiKeyAccountId`、`LLM_GATEWAY_ACCOUNT_ID`（`common/pool-types.ts`、`common/routing-types.ts`） |
| **Auth Mode（鉴权模式）** | 全局 5 态显式鉴权路由模式（默认恒为 `google_pool`，导出 `AGY_LLM_GATEWAY_URL` **绝不**隐式改写）：`google_pool`（纯 Google OAuth 号池，可选开启 L2 AI Credits 兜底）、`gateway_fallback`（中转站优先，限流/余额耗尽/认证异常/模型不支持时同轮自动回退至 Google OAuth 号池，冷却恢复后自动切回）、`llm_gateway`（纯内部 LLM 中转站，无需 Google OAuth 账号）、`pool_fallback`（OAuth + Key 混合池：`expiry_first` 走 `L1 pool_free -> L2 pool_credits <-> L3 gemini_api_key` 瀑布流，`manual_order` 按统一 `credentialOrder` 混排列表从上往下顺次切换并兜底 L2）与 `gemini_api_key`（直连 Gemini Developer API 密钥池）。 | `cfg.authMode`、`cfg.poolFallbackOrder`、`cfg.poolSelectionPolicy`、`cfg.credentialOrder`、`AuthMode`（`common/routing-types.ts`、`common/credential-order.ts`、`common/gateway.ts`） |
| **Route Tier（路由计费层）** | 单回合实际路由层：`llm_gateway`（Tier 0 内部 LLM 中转站，端点级隔离凭据与独立退避冷却）、`pool_free`（L1 免费配额，显式抑制 `useG1Credits: false`）、`pool_credits`（L2 AI Credits 超额兜底，独立 `creditsCooldown`）、`gemini_api_key`（L3 Gemini API Key 密钥池，不静默降级非 Gemini 模型）。 | `RouteTier`、`resolveWaterfallRoute`（`domain/accounts/waterfall.ts`、`domain/gateway/selection.ts`） |
| **Account Pool（账号池）** | 本机可轮换的账号集合 + 每族 active 指针 + 冷却/配额/AI Credits (`useG1Credits` / `aiCreditsBalance` / `bankedResets`) 快照；持久化在 `pool.json`。 | `AccountPoolManager`（`host/pool.ts`） |
| **Credential Slot（凭据槽）** | 同一时刻只允许一个 agy 进程占用的系统凭据/钥匙串资源；跨会话串行化。 | `acquireSlotLease` / `credentialSlotMutex` |
| **Session Binding（会话绑定）** | DSH 会话 ↔ agy conversation 的映射，决定 `session/resume` 还是重建。 | `SessionStore`、`binding.conversationId` |
| **Run / Attempt** | 一次 DSH 模型调用对应的一次 agy 运行；ACP 与 CLI 是两种 transport。 | `AttemptInput`、`runAcpAttempt`、`runAgyAttempt` |
| **Aux Call（辅助调用）** | 标题/压缩/翻译等非用户主对话调用，使用中立工作区以稳定缓存。 | `auxNeutralWorkspace`、`call-context.ts` |

## 2. 配额与可用性（本项目的核心模型）

| 概念 | 定义 | 代码锚点 |
| --- | --- | --- |
| **Model Family（配额族）** | 账号级配额组：`google` / `argon` / `anthropic` / `openai`。**`quotas.google.description` 是否显式列名 Argon 是唯一判据**：列名 ⇒ `argonSharesGoogleGroup(acc)` 为真（`agy 1.5.15+` 付费共享组），`google` ↔ `argon` 共享同一物理配额桶、冷却、倒计时与同账号指针，UI 只渲染**一个**配额桶；未列名 ⇒ 二者账本独立。`quotas.argon` 行单独存在**不构成**独立证据——上游会把合并组同时写在两个 key 下（argon 那份通常只带同一个 weekly 窗口、没有自己的 5h 行），据此判独立会让账号卡片长出第二个幽灵「Argon 0%」桶（2026-11-25）。 | `ModelFamily`、`effectiveFamilyQuota()`、`argonSharesGoogleGroup()` |
| **Model Bucket（模型桶）** | 族内的 per-model 配额桶，例如图片模型 `gemini-3.1-flash-image`。Google 本来就按 model 计量，family 只是聚合。 | `FamilyQuotaInfo.models[]` |
| **Quota Snapshot（配额快照）** | 某族某时刻的 `remainingFraction` / `weeklyFraction` / reset / `models[]` / `updatedAt`。 | `FamilyQuotaInfo` |
| **Family Cooldown（族级冷却）** | 账号级硬拒绝（如 `Individual quota reached`）导致**整个族**暂不可用。 | `cooldowns[family]` |
| **Model Cooldown（模型级暂停）** | 单个桶的 429（如 `on this model`、`generate_image`）只暂停**该模型**，族与其他模型照常。 | `modelCooldowns[baseSlug]`、`recordModelFailure` |
| **Quota Bench（主动让路）** | 可通过 `cfg.lowQuotaCooldown`（默认 `true`）控制的主动配额保护：开启时，剩余量过低（5h ≤10% 或周 ≤5%）主动退出轮换，到 reset 自动恢复；关闭时不因剩余量预先排除账号，但真实 429 / 模型级 429 冷却仍生效。 | `lowQuotaCooldown`、`LOW_QUOTA_5H`、`isQuotaBenched()`、`AccountPoolManager.isLowQuotaCooldownEnabled()` |
| **Eligibility（资格）** | 一个账号能否服务「某族 + 某模型」：`disabled` / `auth` / `model-unsupported` / `cooldown` / `model-cooldown` / `quota`。 | `explainIneligibility()` |
| **Quota Model（第二配额维度）** | 生图请求同时受「驱动聊天模型」与「图片模型桶」约束；`quotaModel` 就是后者。 | `quotaModel`、`isModelQuotaClear()` |
| **Sticky Pointer（粘性指针）** | 每族当前唯一使用的账号；同族全会话严格锁死在此指针上，只有不可用才前进。 | `activeAccountIds[family]`、`lastActiveAccountId` |
| **Local Rotation（局部轮换）** | 一次生图请求内部的换号：用 `avoidAccountIds` + `findAccount()`，**不移动**粘性指针。 | `ImageService.runAttempts` |
| **Session Binding（会话绑定）** | 某个 DSH 会话在某族上实际跑过的账号与 `agy` 对话映射（`store` 的 `<sessionKey>:<accountId>`）。**仅当该族当前活跃账号仍是该账号时**用于复用原生对话；**绝不**压过 `activeAccountIds[family]` 或在旧号额度恢复后复活切回。 | `stickyAccount()`、`applyContextDigest` |
| **Quota Hops（换号预算）** | 一次请求内允许因配额再试的账号数上限（`min(启用账号数-1,16)`）。 | `poolQuotaHops` |
| **Failover（失败接管）** | 冷却/暂停当前账号并切到下一个可用账号；TOS 终态**永不**跨账号。 | `quota-failover.ts` |

### 账号池生命周期：主账号只播种一次

1. **主账号（`acc_primary`，`systemHome`）只在「首次安装」自动出现**：启动时只有 `pool.json` 与 `pool.json.last-good` **都不存在**（`PoolStore.load().firstRun`）才播种；播种后写入 `primarySeeded: true`。
2. **删除主账号是终局决定**：`primarySeeded` 为真时启动**绝不**重建主账号（`deleteAccount` 同步落盘该标记）。升级前的旧池（无该标记）同样按「已安装」处理：缺失即遵从，只回填标记，不重建。
3. **回填/迁移不重写账号数据**：`primarySeeded` 只在播种、删除、显式登录三种动作时写入；仅仅加载已有池（例如切换 locale）不落盘（沿用「本地化不改写账号数据」）。
4. **唯一显式恢复路径是用户动作**：`/agy auth`（主账号登录）走 `materializePrimaryAccount()` 就地重建/归一化 `systemHome` 行；**严禁**回落到 `accounts[0]` 之类的隔离账号（那会把系统账号的邮箱/配额头衔挂到备用账号上）。`pool.json` 被清空等同于重新安装。
5. **损坏的 `pool.json` 不算首次安装**：留 `.corrupt-*` 取证副本，池以空集启动，由用户显式重新添加账号（不变量 5：无可用账号必须显式报错）。
6. **旧标记 `primaryDismissed` 与 `primarySeeded` 同步维护**：`primaryDismissed` 是早期版本写下的同一决定的标记，快照合并（`PoolStore.persist`）仍在读它，因此删除时一并置位、启动时一并尊重、显式登录时一并清除；两者不一致会表现为「重启后主账号又回来」。

### 调度不变量（任何改动都不得破坏）

1. **族冷却 ⇒ 全族不可用；模型冷却 ⇒ 仅该模型不可用。** 模型级 429 禁止写族冷却。
2. **生图不得移动粘性指针**：图片桶耗尽只影响图片，不能打断并行的聊天回合。
3. **Argon 与 Gemini 账本规则**：`google.description` 未列名 Argon 时，二者账本/冷却/指针完全独立（缺行是「未知」，绝不借用）；当且仅当 `argonSharesGoogleGroup(acc)` 为真（`agy 1.5.15+` 折叠共享组，判据只看 `description`，`quotas.argon` 行的存在不改变结论）时，`google` ↔ `argon` 双向共享配额门控、冷却（`effectiveFamilyCooldown`）、倒计时、活跃指针与会话粘性（`sharedArgonPeerFamily`），且 `resolveFamilyPinnedId` / `findPinnedCandidate` 在仅单侧有指针时仍将共享组 `google` 与 `argon` 锁在同一账号上，确保 Orchestrator (Argon) 规划、执行与内部子代理同账号运行并在任一侧 429/切号时同步切换。
4. **`TOS_VIOLATION` 永不跨账号重试**，避免连坐封号。
5. **无可用账号时必须显式报错**，严禁 `account = undefined` 回落系统主账号。
6. **启动迁移**清掉历史遗留的「模型级 429 写出的族冷却」。
7. **用户「清除冷却」** = 清该族冷却 + 该账号全部模型桶（`quotaGateClearedAt` 仅用于主动让路）。
8. **低额度主动让路按实例配置**：`lowQuotaCooldown` 默认 `true`；关闭时不因 5h ≤10%、周 ≤5% 或匹配请求模型的低模型桶额度预先冷却/切号，但任何真实族级或模型级 429 冷却仍按原规则阻止选号。该策略必须由各自 `AccountPoolManager` 的配置 getter 显式传入纯选择/倒计时函数；不同 HostServices、图片 CLI 与客户端状态不得共享可变模块级策略。环境变量 `DSH_AGY_LOW_QUOTA_COOLDOWN` 覆盖运行时配置。
9. **同模型族严格单一活跃账号（防封号最高优先级）**：支持 `poolSelectionPolicy`（`expiry_first` 快过期优先 vs `manual_order` 列表顺序，切换策略重置过期指针，显式手动置顶优先）；`sessions.json` 历史绑定绝不压过当前活跃指针；禁止同族内按窄能力拆号；除跨模型族与生图单请求局部轮换外，同族严格锁定单一活跃账号。
10. **瀑布流与统一混排顺次调度不变量**：`pool_fallback`、`gateway_fallback`、`llm_gateway` 与开启 `useG1Credits` 的 `google_pool` 均经 `resolveWaterfallRoute()` 调度。其中：
   - **显式选择原则**：`authMode` 默认恒为 `google_pool`，导出 `AGY_LLM_GATEWAY_URL` 绝不静默改写 `authMode`，必须由用户经 `DSH_AGY_AUTH_MODE` / 控制台 / `/agy auth-mode` 显式启用 `llm_gateway` 或 `gateway_fallback`。
   - **中转站优先与回退**：`llm_gateway` 仅选 `llm_gateway` 槽位；`gateway_fallback` 始终以 `llm_gateway` 为 Tier 0 首选（不受 `credentialOrder` 降级），当网关处于冷却、认证失败冷却、禁用或当前模型不兼容（白名单不匹配或 TTL 内被拒）时自动回退至 Google OAuth 号池（池内遵守 `poolSelectionPolicy`）及可选 L2/L3，网关恢复后自动切回；中转站故障绝不标记 Google OAuth 账号 `authRequired` 或写入 OAuth 冷却。
   - **统一混排与 L1/L2/L3**：`pool_fallback` + `manual_order` 走 `resolveUnifiedManualRoute()`（`domain/accounts/unified-waterfall.ts`），支持 Google OAuth 账号、Gemini API Key（及可选 `llm_gateway`）按 `credentialOrder`（`accId` / `gemini_key:<id>` / `gemini_api_key` / `llm_gateway`）跨类型混排从上往下顺次切换，显式手动置顶时间戳（`manualPinAtByFamily` vs `keyPool.manualPinAt`，不与自动 `markAccountActive`/`markActive` 混淆）按族竞争优先；`expiry_first` 走 L1 `pool_free` →（按 `poolFallbackOrder`）L2 `pool_credits` ↔ L3 `gemini_api_key`。L1 强制抑制 `useG1Credits: false`；L2 豁免 L1 冷却与让路并独立记录 `creditsCooldown`，成功不清除 L1 冷却；L3/API Key 槽位仅服务纯 Gemini 模型，Claude / Orchestrator / Argon / GPT-OSS 绝不静默降级；高顺位槽位或 L1 重置后自动切回；`RoutingChangeBus` 在策略/模式/顺序/密钥池/网关状态/冷却变更时毫秒级唤醒 `waitForPoolReset()`。

## 3. 传输与上下文

| 概念 | 定义 | 代码锚点 |
| --- | --- | --- |
| **Transport** | `acp`（默认，常驻 JSON-RPC）与 `cli`（`agy -p`，一次性）。 | `cfg.transport`、`AgyTransportMode` |
| **Single-turn CLI fallback** | 仅当 ACP 在**流式开始前**失败或零产出时，本回合改走 CLI；AUTH/身份失败**不回退**。 | `retryOnCli`、`settleEarlyFailure` |
| **Session-cumulative usage** | ACP `session/prompt` 的 usage 是会话累计；per-call 值在 `transcript.jsonl`。 | `transcript-usage.ts` |
| **Cache Bucket** | 按本地日聚合的缓存命中/上下文统计。 | `cacheMetrics`、`cacheStats` |

## 4. 能力域

| 能力 | 入口 | 说明 |
| --- | --- | --- |
| 文本/工具 | `AgyAdapter` | 文件、命令、搜索、浏览器、子代理等由 agy 内部工具执行并镜像为 `agy_tool` 卡片 |
| 生图 | `agy_image` / `dsh-agy-image` / `/agy image` | 驱动模型 + 图片模型桶；支持参考图、比例、产物校验、局部轮换 |
| 翻译 | `/tsl` | `TranslationService`，独立重试预算 |
| 子代理/后台 | `SubagentTracker`、`backgroundWakeup` | transcript tail、看门狗保活 |
| 预热 | `WarmupService` | 避开冷却/让路账号 |
| 账号管理 | `/agy ...`、`/plugins/agy-link/*`、账号池面板 | 登录、启停、当前账号、配额同步、清除冷却 |

## 5. 概念 → UI

| UI 元素 | 展示的概念 |
| --- | --- |
| 账号卡片「冷却中」 | `isFamilyCooling()` = 族冷却 ∪ 主动让路 |
| 账号卡片「单模型暂停: … → HH:MM」 | `modelCooldowns`（图片桶等） |
| 族条下的「图片额度」行 | `quotas[family].models[]` 中 image 桶的剩余与 reset |
| 「设为当前」 | `activeAccountIds[family]` 指针 |
| 「清除冷却」 | 族冷却 + 模型桶 + 主动让路覆盖 |
| 控制台 Tab 1–4 映射 | Tab 1（`accounts`：无顶部模式伪 Tab，动作工具栏含 `+ 添加 Google 账号` / `+ 添加 API Key` / 预热 / 刷新，下方同一列表按 `credentialOrder` 平行渲染 OAuth 与 `GeminiKeyCard` 卡片并在策略外只降对比度标「未参与当前策略」，`RoutingPolicyRows` 将 `authMode` 下拉策略选择器与调度/预热/Base URL 归组于 `section.poolSchedule`）/ Tab 2（`models`）/ Tab 3（`features`）/ Tab 4（`runtime`：执行/MCP/自动压缩 + 生态 + 对话存储清理） |

## 6. 文档索引

- 风控与配额规则：[quota-and-risk-control.md](quota-and-risk-control.md)
- 凭据生命周期：[credential-lifecycle.md](credential-lifecycle.md)
- 生图细节：[image.md](image.md)
- 其余维度见 [README.md](README.md)
