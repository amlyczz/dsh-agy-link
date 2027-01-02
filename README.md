<h1 align="center">🛰️ dsh-agy-link</h1>

<p align="center">
  <b>DeepSeek Harness × Google Antigravity / Gemini App / Gemini API Key</b> — 统一多凭证池与官方 agy CLI / ACP 桥接 / Unified Multi-Credential Pool & Native Bridge for DSH
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-agy-link"><img src="https://img.shields.io/npm/v/dsh-agy-link?color=cb3837&label=npm&logo=npm" alt="npm"/></a>
  <a href="https://www.npmjs.com/package/dsh-agy-link"><img src="https://img.shields.io/npm/dm/dsh-agy-link?color=2563eb&label=downloads" alt="npm downloads"/></a>
  <a href="https://github.com/amlyczz/dsh-agy-link/stargazers"><img src="https://img.shields.io/github/stars/amlyczz/dsh-agy-link?style=flat&logo=github&color=f59e0b" alt="GitHub stars"/></a>
  <a href="https://github.com/amlyczz/dsh-agy-link/network/members"><img src="https://img.shields.io/github/forks/amlyczz/dsh-agy-link?style=flat&logo=github" alt="GitHub forks"/></a>
  <a href="https://github.com/amlyczz/dsh-agy-link/actions/workflows/ci.yml"><img src="https://github.com/amlyczz/dsh-agy-link/actions/workflows/ci.yml/badge.svg" alt="CI"/></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="License: MITNC-1.0"/></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24-green" alt="node"/>
  <img src="https://img.shields.io/badge/agy-%3E%3D1.5-purple" alt="agy >=1.5"/>
</p>

<p align="center">
  <b>🌐 语言：</b>
  <a href="./docs/README.en.md">English</a> ·
  <a href="./docs/CONFIGURATION.md">完整配置文档</a> ·
  <a href="./docs/ARCHITECTURE.md">架构说明</a> ·
  <a href="./docs/SECURITY-NOTES.md">安全说明</a>
</p>

---

# 中文

把 **Google Antigravity、Gemini App 与 Gemini API Key 等统一接入 DeepSeek Harness（DSH）** —— 支持**统一多凭证池混排与拖动排序**、**按模型族独立路由的多账号智能池化**、**CLI 优先官方多 Bucket 配额监控（5 小时滚动 + 7 天周额度）**、**短进程 `-p` 与持久化 `agy acp` 双传输模式**、**浏览器免粘贴一键登录**、**对话内生图（`agy_image` / `/agy image` / `dsh-agy-image`）**、**多模态附件与 Generative UI 内嵌渲染**，以及**多账号定制生态白名单同步**。由官方未修改的 `agy` CLI 驱动，完整支持流式输出、思考折叠、原生工具卡片与 1M 物理上下文精确计量。

<p align="center">
  <img src="./docs/assets/console.png" alt="Antigravity 4 标签管理控制台 — 多账号池、三级瀑布流路由与多 Bucket 配额监控" width="760" />
</p>
<p align="center">
  <img src="./docs/assets/model-picker.png" alt="DSH 模型选择器中的 Antigravity (agy CLI) 模型列表" width="240" />
  &nbsp;&nbsp;
  <img src="./docs/assets/models-orchestrator.png" alt="模型与编排器（Orchestrator Planner/Executor）配置" width="520" />
</p>
<p align="center">
  <img src="./docs/assets/settings.png" alt="功能与界面标签页：/tsl、生图、/atw 旁路提问、/a* 快捷命令与 UI 开关" width="380" />
  &nbsp;&nbsp;
  <img src="./docs/assets/runtime-ecosystem.png" alt="运行与生态标签页：ACP 状态、反向 MCP 桥、定制生态同步与对话存储管理" width="380" />
</p>
<p align="center">
  <img src="./docs/assets/btw-dock.png" alt="/atw 输入框上方流式只读旁路问答卡片" width="440" />
  &nbsp;&nbsp;
  <img src="./docs/assets/orchestration.png" alt="Orchestrator 右栏编排视图：双席位、计划、待办、子代理与 1M 用量" width="310" />
</p>
<p align="center">
  <img src="./docs/assets/token-usage.png" alt="原生上下文缓存与 Token 用量统计" width="330" />
  &nbsp;&nbsp;
  <img src="./docs/assets/context-metering.png" alt="1M 物理上下文负载精确计量" width="310" />
</p>

---

> 🚨 **【国内用户核心前置：必须开启系统代理 / TUN 模式！】**
>
> Google Antigravity 服务及 OAuth 登录需要直连 Google 海外服务器（`oauth2.googleapis.com`、`daily-cloudcode-pa.googleapis.com` 等）。
>
> 1. **推荐方式（最稳妥）**：开启代理工具（Clash / Surge / v2rayA / Sing-box / Loon 等）的 **TUN 虚拟网卡模式（或系统代理全局接管）**，确保终端命令、后台 Node.js 进程及浏览器均能顺畅访问 Google 网络。
> 2. **终端代理环境变量**：若终端未被代理自动接管，启动 DSH 或运行命令前请在终端中执行：
>    ```bash
>    export HTTPS_PROXY=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890 ALL_PROXY=socks5://127.0.0.1:7890
>    ```
>    *(注：端口 `7890` 请替换为你本地代理软件的实际端口)*
> 3. **GUI 单账号独立代理**：进入 DSH「设置 → 插件 → Antigravity」或点击顶部 `AGY` 徽标，点击卡片上的「🌐 代理」按钮，可为特定账号单独绑定专属代理 URL，实现多账号不同 IP 出口隔离。

---

## 🌟 核心能力：多账号池化、三级瀑布流与风控防封

拥有多个 Google Antigravity / Gemini 账号或 API Key？**dsh-agy-link 让多凭证调度自动化、可视化且风控友好**：

- 👥 **多账号池化与独立沙箱**：在 DSH 内添加任意数量的 Google OAuth 账号与 Gemini API Key 凭证卡片，每个备用账号拥有独立 HOME 目录沙箱与 `0600` 原子化凭证（带 `.bak` 自愈备份）。Windows 上自动适配 `agy 1.5.30+` / `1.6.4` 统一凭据槽（`gemini:antigravity-unified` / `gemini:antigravity`）并以「身份级引用计数租约」协调并发，**同一账号的多会话并行运行**，仅跨账号切换时短暂串行交接；macOS 支持 `macFileAuthOnly` 纯文件凭据模式与 `bootId` 缓存自愈。
- ⚡ **按模型族独立切换与冷却 (`Gemini` / `Claude`)**：控制台每个模型族独立显示「当前使用 / 预计使用 / 设为当前」并支持独立冷却与清除冷却；某个模型族限流不影响其余模型族正常调度。
- 🔄 **三级瀑布流与凭证混排调度 (`google_pool` / `pool_fallback` / `gemini_api_key`)**：支持 `expiry_first`（快过期优先）与 `manual_order`（严格按 `credentialOrder` OAuth + API Key 混排顺次切换）策略；L1 免费配额耗尽后可按 `credits_then_key` / `key_then_credits` 顺序平滑瀑布流降级至 L2 **AI Credits**（`useG1Credits` / `/agy credits`）或 L3 **Gemini API Key 备用池**，配合 **配额重置卡**（`/agy reset-card`）与 `RoutingChangeBus` 实时唤醒，对话不中断。
- 📊 **CLI 优先多 Bucket 配额监控与自动预热**：默认通过官方 `agy -p /usage` 采集配额（`quotaViaCli: true`），同时展示 **5 小时滚动额度** 与 **7 天周额度** 及消耗节奏指示；支持单账号/一键预热及宿主驱动的持久化预热进度条，可按需开启到达重置窗口自动预热（`autoWarmup`）。
- 🧠 **抖动安全鉴权与风控熔断**：基于 agy 运行日志的 `keyringAuth` 传输证据精准区分代理抖动（自动按 `NETWORK` 重试）与真实登出（粘性 `authRequired` 需二次确认），绝不误伤健康账号；遇 `TOS_VIOLATION` 立即隔离该账号并停止自动故障转移，防止连坐封号。
- 🔑 **统一凭据入口（OAuth / Token / API Key，开启实验开关后解锁 Gemini App 与多模态媒体）**：控制台「➕ 添加账号」弹窗默认收纳浏览器免粘贴 PKCE 回环登录（含手动回调粘贴兜底）、`refresh_token` / Token JSON 导入与多 Gemini API Key 管理；在「功能与界面 → 实验性功能」按需开启后可额外解锁 **Gemini App (Task Mode)** 桌面端通道，以及带 Cost Gate 计费防护的 **多模态媒体（`agy_media`：视频/音乐/TTS）与深度研究（`agy_research`）** 工具。具备抖动安全 `NETWORK`/`AUTH` 区分与 `TOS_VIOLATION` 熔断。
- 🧪 **实验性可选通道：Gemini App 桌面端**（**默认关闭**，留给社区共建）：与主 `agy` CLI 完全解耦；需手动在 **功能与界面 → 实验性功能** 中开启。详见下文 [实验性通道说明](#-实验性通道gemini-app-桌面端默认关闭--社区共建) 与 [docs/GEMINI-APP-ARCHITECTURE.md](./docs/GEMINI-APP-ARCHITECTURE.md)。
- 🌐 **独立账号代理**：每个 OAuth 账号与 API Key 均可单独配置 HTTP(S) / SOCKS 代理，未配置时回退全局代理或自动探测系统代理。

---

## ✨ 全功能特性一览

| 能力 | 说明 |
| --- | --- |
| 🎨 **官方专属品牌与 4 标签控制台** | `assets/icon.svg` 矢量微标自适应深浅主题；顶部 `AGY · 别名` 徽标弹窗与「设置 → 插件 → Antigravity」共用 **账号与配额 / 模型与编排 / 功能与界面 / 运行与生态** 4 标签控制台（活跃卡片按钉选模型族显示品牌色边框），窄屏自动切换全屏抽屉并支持触控重排 |
| 📋 **按账号真实模型目录与编排器配置** | 同步 `agy 1.6.x`（含 `Gemini Helium`、`Gemini 4 Neon / Carbon / Hydrogen`、统一折叠的 `Orchestrator` 行与 `Claude Opus/Sonnet 5.5`）模型目录，提供允许清单勾选（`selectedModels`）、`poolWideCatalog` 并集路由、动态思考档自愈，以及 Orchestrator 规划（Planner）/ 执行（Executor）独立模型配置 |
| 🛡️ **4 档权限、OS 沙箱、反向 MCP 桥与提问直连** | 支持 `skip`、`auto`、`accept-edits`、`plan`（`/aplan` 单次只读守卫）与 `--sandbox`；`mcpBridge` 支持 `global/workspace/both/acp`（ACP 会话级直传）、`host-only` 基础工具过滤（含 Windows `win_bash`）、`mcpNativeWeb`（放行 AGY 原生联网）、标准 MCP 工具桥接（支持 DSH PTC 下按步骤投影已授权工具绑定，同时隐藏并拒绝原始 `run_code` 程序）、超长工具名自动压缩与独立 `mcpSchemaDoctor`；`askQuestionBridge` 将 CLI `ask_question` 与 MCP `ask_user_question` 直接桥接至 DSH 原生交互提问卡片。详见[桥接配置](docs/CONFIGURATION.md) |
| ⚡ **默认持久化 `agy acp`、原生插话与多目录工作区** | 默认开启持久化 `agy acp` stdio JSON-RPC 会话池，支持 **ACP 原生轮内插话（steer，直接并入运行中回合不中断重跑）**、非守护后台任务/子代理/Swarm 自动异步保活、**DSH v0.4 多文件夹工作区** 与 **SSH/WSL Execution Host（`host: 'independent'`）**、跨会话 `conversationId` 冲突防线，以及兼容 `dsh-live-compact` 局部修剪与 `@restregular/dsh-memory` 记忆召回的暖缓存保留；流前异常无缝回退 `cli` |
| 🃏 **全链路工具卡片与 Generative UI** | 镜像 Terminal / Diff / Read / Search / MCP（含 `alwaysLoad` 阈值调控与直调拆解）卡片，并为 `swarm`、`run_workflow`、`schedule`、`manage_task`、子代理与 `image-generator` 提供专属卡片；工具结果会剥离 agy 状态信封、解出 MCP `CallToolResult` 载荷（含内联图片）；内置流式超长 URL 熔断防卡顿与 `<agent-embed>` 严格 CSP 沙箱微件 |
| 🧭 **Orchestrator 编排页（右栏）** | 新增「编排」页与会话面板入口（合并进「显示会话面板」功能区，运行中时等同原生子智能体在会话岛/活动分栏中的显示）：两个席位卡（planner / executor 及其模型、调用次数、最近上下文）、planner 的计划（Markdown 渲染）、`update_steps` 待办、子代理与后台任务、按席位着色的工具步骤流，以及本轮 token 与真实上下文窗口；支持 `showOrchestration` / `nativeSubagents` 一键显隐与禁用 |
| 🎬 **多模态附件、原生右侧栏预览与转码** | 通过 `--add-dir` / `addDirs` 安全暂存 **图片、PDF、音频、视频** 附件（非图单文件默认上限 `mediaMaxFileBytes` 20 MiB）；文件/图片/音视频统一在 **DSH 原生右侧栏 `documentpreview`** 预览（支持 `.mp4/.webm/.mov/.mkv`、常见音频与 `.tif/.heic/.avif` 及按需 FFmpeg `H.264 + faststart` 转码缓存，无侧栏时回退灯箱或内联播放）；支持 Mermaid、交互决策芯片、上下文压缩卡与 `builtInMediaPreviewOnly` 远程内置模式 |
| 🎞️ **实验性多模态媒体与深度研究（默认关闭）** | 在「功能与界面 → 实验性功能」按需开启后注册 `agy_media`（视频/音乐/TTS）与 `agy_research`（深度研究），内置 Cost Gate 计费防护、按能力桶独立冷却与多账号轮换 |
| 📊 **原生上下文缓存与 1M 计量** | 无损映射 `cache_read_tokens`、思考 token 与 1M 物理上下文负载计量；超长上下文自动采用 8:2 掐头去尾并按阈值切为临时 `.md` 分页读取 |
| 🎨 **对话内生图与命令行生图** | 注册 `agy_image` DSH 工具（`imageTool: true`）、`/agy image` 命令、`image-generator` 卡片与 `dsh-agy-image` CLI；默认 `gemini-helium`，目录中没有时回退 `gemini-4-hydrogen`（下架的 `gemini-3.8-flash` 只在更旧的 agy 目录里才会被选到），均衡 `medium` 思考档 |
| 🗣 **`/tsl` 大白话翻译 & `/atw` 旁路提问** | `/tsl`（`tslEnabled` 可开关）每会话 1:1 绑定持久化译文卡片（支持替换原文）；`/atw`（`btwEnabled` 可开关）在输入框上方悬浮流式只读问答卡片（SSE 推送 + 多线程切换 + 只读工具步骤，不打断主回合、不污染会话历史） |
| 🧩 **定制生态同步与对话存储清理** | 查看/开关主账号 `plugins`，清点 `mcp` / `skills` / `rules` / `agents`，并按白名单镜像同步至隔离账号池（严格排除凭据、私钥与钥匙串）；支持 `/agy conversations` 与控制台内检查、清理与压缩本地对话占用 |
| ⚡ **全量 `/a*` 快捷斜杠命令族** | 一级命令 `/aplan`、`/agoal`、`/agrill`、`/aboost`、`/aswarm`、`/ateamwork`、`/aschedule`、`/abrowser`、`/acmd`（支持 ACP `available_commands_update` 清单查验与首行索引 0 保序直发主会话），元操作 `/acompact`、`/afork`、`/alearn`、`/atw`（均可通过 `slashCommandsEnabled` 开关） |
| 🌐 **四语国际化与 UI 开关** | 原生接入 `zh` / `en` / `es` / `pt-BR` 四语言字典；提供 `showHeaderBadge`、`showTranslateAction`、`showOrchestration`、`nativeSubagents` 与 `showDecisionChips` opt-out 开关 |

---

## 📋 前置要求

| 前置项 | 说明 / 验证方式 |
| --- | --- |
| **1. 系统网络代理** | **【必须开启】**（开启 TUN 模式或设置 `HTTPS_PROXY`，确保可连接 Google 服务） |
| **2. DeepSeek Harness (DSH)** | 宿主客户端；`dsh --version` 验证 |
| **3. Node.js ≥ 24** | DSH 运行环境；`node --version` 验证 |
| **4. Google Antigravity `agy` CLI (≥ 1.5)** | 按 [Google 官方安装文档](https://antigravity.google/docs/cli/install) 安装；`agy --version` 验证 |

> 💡 即使 `agy` 尚未登录，也可以直接安装插件；随后点击顶部 `AGY` 徽标或进入「设置 → 插件 → Antigravity」，点击「➕ 添加账号」即可直接在浏览器中完成登录。
>
> 💡 **与「Gemini App」通道的区别**：**主通道、`agy` 对话、配额监控及「一键预热 / 自动预热」均仅依赖官方 `agy` CLI，不需要安装 Gemini 桌面端。** 仅当你主动启用可选的 `Gemini App (Task Mode)` 对等通道时，才需要对应条件（控制台自动按宿主平台适配）：macOS 需安装 `/Applications/Gemini.app` 并在系统设置中授予辅助功能权限（驱动使用系统自带 `osascript`，无需 `cua-driver`）；Windows 需安装 `Gemini.exe`；Linux / 无头环境通过填写远端 macOS/Windows Worker 地址接入。

---

## 🚀 快速上手

```bash
# 0. 确保系统代理 / TUN 模式已开启（国内网络必需）：
export HTTPS_PROXY=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890

# 1. 安装插件（npm 官方包，无需编译构建）：
dsh plugin --profile web add dsh-agy-link

# 升级到最新版：
# dsh plugin --profile web add dsh-agy-link@latest --registry https://registry.npmjs.org

# 2. 启动 DSH Web GUI，在输入框检查状态：
#   /agy status

# 3. 登录与添加账号：
#   方式 A：点击顶部导航栏的 "AGY (n)" 徽标 → "➕ 添加账号"，支持浏览器一键登录、导入 Token、Gemini API Key 或可选 Gemini App；
#   方式 B：执行 /agy auth 为主账号发起登录，/agy pool 查看账号 ID，
#           再用 /agy auth <账号 ID|别名|邮箱> 重新登录备用账号，/agy auth-status 查询结果。

# 4. 在 /model 选择器中挑选 Antigravity (agy CLI) 模型，立即开启对话！
```

> 无头运行（`dsh headless`）的最小权限配置见 [docs/CONFIGURATION.md](./docs/CONFIGURATION.md)。

---

## ⚙️ 配置说明

所有配置键、环境变量、默认值与高级选项**只维护一份**：[docs/CONFIGURATION.md](./docs/CONFIGURATION.md)。

常用入口：`/plugin`、设置面板（Antigravity）、`DSH_AGY_*` 环境变量，以及 `~/.dsh/agy-link/runtime-overrides.json`（面板与 `/agy` 热修改写入位置）。

---

## 🗣 `/tsl` 大白话翻译

`/tsl` 调用 Gemini 模型（默认 `gemini-helium` · `low`，耗时约 12 秒；可在设置面板改选 `medium` / `high` 或其他 Gemini 模型）将当前会话的回复重写为通俗口语化的大白话。

```bash
/tsl                       # 翻译上一轮已完成的回复
/tsl 3                     # 翻译指定第 3 轮回复
/tsl --full                # 连同中间工具调用叙述一并翻译
/tsl --text 任意文本…       # 纯文本翻译模式（直接输出，不生成卡片）
/tsl --model claude-sonnet-5-5 --effort medium
/tsl --print               # 在命令执行输出中同步回显译文
/tsl auto on|off|status    # 针对当前会话开启、关闭或查看自动翻译状态
```

- **DSH 原生翻译卡片**：持久化存储于 `plugin:agy-link/translation` 会话记录中，渲染在被翻译回复正下方，刷新或切会话不丢失，且不进入模型可见历史。
- **替换原文显示**：设置面板「译文显示方式」选「替换原文」（`translateDisplay: replace`）后，界面上直接用译文代替被翻译的回复，脚注可随时切回原文；只改显示，会话与模型上下文里的原文不变。
- **回复快捷按钮**：每条助理回复下方提供「译成人话」按钮，支持按需点译历史任意一条消息。
- **1:1 会话绑定 (`translateBindConversation`)**：每个 DSH 会话绑定一条独立翻译会话（`<sessionKey>#tsl`），仅首轮发送译员提示，后续增量传入原文；共享主号池与故障转移。
- **严格 opt-in**：自动翻译默认关闭（`autoTranslate: false`），可在设置面板或通过 `/tsl auto on` 开启，同行右侧两个下拉框可直接修改翻译模型与思考强度。

---

## 🎨 生图（`agy_image` + `/agy image` + `dsh-agy-image`）

插件把 `agy` 内置生图（`generate_image` / `image-generator`）接入三条统一入口，全部底层复用同一个 `ImageService` 与真实 `AgyAdapter`（`purpose: 'image'`），共享号池调度、配额/地区失败自动换号、代理与 `--effort` 自愈重试。未显式配置时自动选用 `gemini-helium`，目录中没有时用 `gemini-4-hydrogen`（仅在更旧的 agy 目录里两者都没有时才退回已下架的 `gemini-3.8-flash`），默认思考档为均衡的 `medium`。

1. **对话内工具 `agy_image`**：默认开启（`imageTool: true`），任意 DSH 模型（包括非 Antigravity 模型）均可在对话中直接调用 Antigravity 生图或改图。
2. **斜杠命令 `/agy image`（别名 `/agy img`）**：在聊天框内快速生成或编辑图片，结果直接渲染为内联 Markdown 图片与元信息；模型执行过程中调用的 `image-generator` 子代理也会渲染为带缩略图与灯箱的预览卡片。
   ```bash
   /agy image 一只戴墨镜的柴犬，扁平插画风 -a 16:9 -n shiba
   /agy img 把背景换成夜晚 -i ./day.png
   ```
3. **无头命令行 `dsh-agy-image`**：适合脚本与批处理工作流（不额外暴露 HTTP 端点）。
   ```bash
   dsh-agy-image -p "一只戴墨镜的柴犬，扁平插画风" -a 16:9 -o ./dog.jpg
   dsh-agy-image -p "把背景换成夜晚" -i ./day.png -n night_scene --json
   ```

- **固定参数与强校验**：透传 `Prompt`、`ImageName`、`AspectRatio`（14 种比例：`1:1`、`2:3`、`3:2`、`3:4`、`4:3`、`4:5`、`5:4`、`9:16`、`16:9`、`21:9`、`1:8`、`8:1`、`1:4`、`4:1`）及 `ImagePaths`；产出前强校验文件存在、魔数（PNG/JPEG/WebP/GIF/BMP）、宽高、`imageMaxBytes`（默认 20 MiB）与比例 3% 容差。
- **`--json` 输出与退出码**：返回 `{ok, path, mime, width, height, aspectRatio, bytes, model, effort, durationMs, attempts, accountId?, conversationId?}`，失败携带稳定 `code`；退出码：`0` 成功 · `2` 参数错误 · `3` 找不到 agy · `4` 生成失败 · `5` 产物校验失败 · `6` 账号/地区不可用。

---

## 🧩 定制生态同步与 `/agy` 命令族

### Antigravity 定制生态管理与同步
- 设置面板内置折叠式 **Antigravity 定制生态** 面板，汇总主账号及工作区的 **Plugins / MCP 服务 / 自定义 Agent / Skills / Rules** 数量，展开可在线启停插件或设为默认 `--agent`，点击「同步至号池」即可立即同步。
- 默认开启启动与请求前轻量白名单同步（`syncAccountCustomizations: true`）：仅镜像 `plugins`、`skills`、`rules`、`agents` 与 MCP 配置到隔离池账号，**绝不触碰** `.env`、OAuth Token、私钥（`.pem`/`.key`）、日志与钥匙串。

### 常用 `/agy` 斜杠命令
| 分组 | 命令 |
| --- | --- |
| **状态、号池与路由** | `/agy status` · `/agy pool` · `/agy add-account [alias]` · `/agy use <id> [family]` · `/agy enable-account` / `disable-account` / `remove-account` · `/agy refresh-quota` · `/agy clear-cooldown` · `/agy credits` · `/agy reset-card` · `/agy auth-mode` · `/agy pool-policy` · `/agy fallback-order` · `/agy gemini-key` · `/agy models` |
| **认证登录** | `/agy auth [id\|alias\|email]` · `/agy auth-status` · `/agy auth-code <code>` · `/agy import <refresh_token_or_json> [alias]` |
| **运行与安全** | `/agy mode <skip\|auto\|plan\|accept-edits>` · `/agy sandbox [on\|off]` · `/agy transport [cli\|acp\|status]` · `/agy agent [name\|off]` · `/agy settings [show\|<json_or_path>\|clear]` · `/agy effort <low\|medium\|high\|xhigh\|max\|default>` · `/agy workspace [path]` · `/agy add-dir` |
| **生态、存储与目标** | `/agy plugins [list\|enable <id>\|disable <id>]` · `/agy mcp` · `/agy skills` · `/agy agents [list\|use <name>\|off]` · `/agy sync-ecosystem` · `/agy conversations [list\|clean\|compact]` · `/agy goal [status\|set\|edit\|pause\|resume\|complete\|clear]` · `/agy session [info\|clear]` |
| **工作流桥接** | `/agy btw <问题>`（只读旁路提问）· `/agy fork [list\|restore <id>\|<提示>]`（分支快照与回溯）· `/agy grill [主题]` / `/agy grill-me`（结构化需求对齐追问）· `/agy learn [--apply] [焦点]`（沉淀 Skill/Rule 到 `.agents/`）· `/agy compact [焦点]`（压缩摘要并重置绑定）· `/agy doctor` |
| **顶级 `/a*` 快捷命令（直入会话）** | `/aplan [任务]`（单轮只读）· `/agoal <目标\|status\|...>`（立项并开跑）· `/agrill [主题]` · `/aboost [任务]` · `/aswarm <任务>` · `/ateamwork <任务>` · `/aschedule <指令>` · `/abrowser <任务>` · `/acmd </命令\|list>`。**仅 Antigravity 会话可用**；其他 provider 的会话会返回「需先切换到 Antigravity」的说明卡（`/agy ...` 命令不受限制） |
| **顶级 `/a*` 快捷命令（旁路/元操作）** | `/atw <问题>`（只读旁路问答卡片）· `/tsl`（大白话翻译）· `/acompact [焦点]` · `/afork [...]` · `/alearn [--apply] [焦点]` |

---

## 🧪 实验性通道：Gemini App 桌面端（默认关闭 / 社区共建）

本插件保留了 **Gemini App (Task Mode)** 桌面端对等通道代码，但**默认关闭**且**在关闭状态下隐藏对应卡片与添加入口、不触发任何系统探测**。

- **为什么默认关闭**：Gemini App 内置的消费级 Task Mode Harness 与官方工程级 `agy` CLI 相比**编码效果差距明显**（缺乏原生结构化工具卡片、Prompt Cache 控制与深度仓库验证闭环，且 OS UIA 轮询延迟更高）。**日常写代码强烈建议以 `agy` CLI + OAuth 号池 + `GEMINI_API_KEY` 为主。**
- **定位与安全边界**：仅适合希望在零封号风险前提下（纯桌面 UIA，不扒 Cookie、不挂 CDP、不改二进制）复用消费级 Gemini App 独立 5h/周额度桶的用户，或供社区继续完善。
- **如何手动开启**：打开 Antigravity 管理控制台 → **功能与界面 → 实验性功能 → Gemini App 桌面端通道（开启）**，开启后即可在「➕ 添加账号」弹窗中看到 **Gemini App** 标签页。关闭该开关会立即隐藏卡片/入口并释放路由归属。

### 当前平台进度与已知问题（欢迎社区 PR）

| 平台 | 当前实现状态 | 已知限制 / 待完善 |
| --- | --- | --- |
| **Windows (`Gemini.exe 1.29+`)** | 内核隔离 Win32 后台桌面（`WinSta0\\DshGeminiBg`，零抢焦点）、纯 C# 5 UIA 原生直聊与思考/Markdown 解析、`session-threads.json` 持久化与同名消歧、无损超长历史归档、`Usage limits` 用量读取、通用中途自动授权（`TryApprovePendingAuth`）、`--user-data-dir` 多实例隔离 | 强依赖官方桌面端 UIA 控件树与文案，官方版本更新可能引发选择器漂移；冷启动/切后台桌面耗时较长；中途授权匹配规则可能随官方界面改动失效；无法复用 DSH 原生工具/Skills/子代理；`Gemini.exe 1.29.2` 禁用 `--proxy-server`（仅走环境变量与 `sys_preferences.json`） |
| **macOS (`Gemini.app`)** | 仍走 `osascript` 辅助功能 + `.gemini-handoff/` 文件交接 | 尚未移植原生 UIA 直聊、思考解析、用量读取与后台隔离桌面 |
| **Linux / 无头环境** | 仅支持远端 `remote-worker` HTTP 桥接 | 需自备远端 macOS/Windows 节点 |

> 另注：Google 2026 年 12 月已启动官方 Google AI Ultra 第三方 Coding Agent 试点（inference-only OAuth）；待官方渠道扩大开放后，将是比桌面 UIA 更优雅的长期方案。

---

## 🔌 外部进程凭据租约 API（External credential lease）

Windows 上所有 `agy.exe` 共用同一个凭据管理器条目 `gemini:antigravity`，改 HOME/USERPROFILE 只换会话目录、不换身份。插件自己的运行会协调这个槽，但**自己启动官方 `agy` 的外部进程**（例如需要扛过 DSH 重启的长任务 runner）看不到插件内存里的计数：插件可能在它运行途中切换槽位，它也无法以池内备用账号身份运行。租约 API 让外部进程参与同一套协调——选号、取槽和失败结算复用插件自身运行的同一套逻辑。

**两种租约**（与插件自己的 provider / ACP / 预热 / 配额路径一致）：
- **隔离备用账号 + agy ≥ 1.5**：**不占凭据槽**（`slot: false`）。返回的 `env` 含 `SSH_CONNECTION`，agy 因此只读该账号自己的 token 文件，可与其它账号无锁并行。发放前插件会把这个 token 文件刷新进 CLI 安全窗口（与 CLI 配额读取同一逻辑：带着快过期的 token 启动的 agy 可能回退到交互式浏览器登录）。agy 版本未知时先探测再决定；探测失败按占槽处理（对任何版本都安全）。
- **主账号，或 agy < 1.5 的隔离账号**：在租约期间持有凭据槽（`slot: true`，同号并行快路径 / 切号交接照旧）。

**发现端点**：插件拿到 web 端口后原子写入 `<号池目录>/.link-endpoint.json`（号池目录即 `pool.json` 所在目录，默认 `~/.dsh/agy-accounts`，设了 `DSH_STATE_DIR` 时为 `$DSH_STATE_DIR/agy-accounts`）：`{"url":"http://127.0.0.1:<port>/plugins/agy-link","pid":<pid>,"startedAt":<epoch ms>,"token":"<64 位十六进制>"}`，文件权限 `0600`（POSIX 上写完会校验属主与权限，不符即删除文件、接口不可用；Windows 继承号池目录的 ACL）。`token` 每次插件启动重新生成，插件卸载时仅当文件仍是本进程写的才删除。

**鉴权**：所有 `/lease*` 请求都必须带 `Authorization: Bearer <token>`（取自同一次读到的 `.link-endpoint.json`），缺失或不符一律 `401 unauthorized`，且在来源与方法检查之前判定；拿不到发现文件就无法租号。所有请求/响应都是 JSON；错误统一为 `{ "ok": false, "code": "...", "error": "..." }`。带非本机 `Origin` 的浏览器请求一律 `403 cross_origin`。

| 端点 | 请求体 | 成功响应 | 错误 |
| --- | --- | --- | --- |
| `POST /lease/acquire` | `holder`（必填，≤200 字符）、`model?`、`accountId?` / `accountDir?`（**钉住**账号：续接对话必须回到拥有它的账号）、`ttlMs?`（默认 120000，夹到 15000–600000）、`waitMs?`（等槽上限，默认同 one-shot：`dispatchTimeoutMinutes × 60000`，未配置时 60000，最大 1 小时） | `{ ok, leaseId, ttlMs, expiresAt, slot, env, account: { id, email, alias, primary, isolated, home, proxyUrl } }` | `400 invalid_json/invalid_request` · `404 account_not_found` · `409 account_unavailable`（钉住的账号已停用 / 需重登 / 槽拒绝交接 / token 无法刷新进安全窗口）· `503 no_account`（附 `retryAfterMs`，已知时）· `504 slot_timeout` · `502 slot_error`（如主账号身份暂时无法在线核验，可重试） |
| `POST /lease/renew` | `leaseId`、`ttlMs?` | `{ ok, expiresAt }` | `404 lease_not_found`（未知或已过期） |
| `POST /lease/release` | `leaseId`、`ok?`、`error?`（截断到 8 KiB）、`model?` | `{ ok, outcome }`，`outcome ∈ success / quota / tos / model_unsupported / eligibility / auth / other / none` | `404 lease_not_found` |
| `GET /lease` | — | `{ leases: [{ leaseId, holder, accountId, email, acquiredAt, expiresAt, slot }] }`（诊断用） | — |

使用要点：
- **钉住账号**时只检查「存在、启用、未标记需重登」，不看冷却；不钉住时按插件自身的调度规则选号，槽拒绝交接（按 one-shot 规则结算）或 token 无法就绪时换下一个账号（同一账号不会试两次）。
- 启动 agy 时把返回的 `env` **原样叠加**到自己的进程环境上：隔离账号的 `HOME`/`USERPROFILE`/`HOMEDRIVE`/`HOMEPATH`/`GEMINI_CLI_HOME`/`ANTIGRAVITY_*`/`SSH_CONNECTION`（与插件 `isolatedHomeEnv` 相同）、代理变量（Windows 上只保留大写一种写法）、含本机回环地址的 `NO_PROXY`，以及 `AGY_CLI_*`/`BROWSER`/`CI` 静默无头开关。`env` 不包含宿主自身的其它环境变量。`account.proxyUrl` 照旧返回。
- `account.home` 是插件自己运行该账号时用的 HOME：隔离账号是它的独立目录，**主账号是插件宿主的用户目录（`os.homedir()`）**。主账号的 agy 对话就存在这里（例如 DSH-ASA 启动器会把宿主的 USERPROFILE 指到自己的数据目录），所以要续接主账号的对话时，调用方应据此自行设置 `HOME`/`USERPROFILE`；主账号的 `env` 里不含任何 HOME 重定位变量。用 `accountDir` 钉住时，传入主账号的 `home` 也能钉住主账号（规范化比较，Windows 不区分大小写）。
- 运行期间按 TTL 定期 `renew`（不占槽的租约同样需要）；结束后**恰好一次** `release`：`ok: true` 记一次成功，`ok: false` 加 agy 的错误文本按插件 one-shot 失败分类结算（TOS 隔离、额度冷却、模型不支持、地区资格、登出），省略 `ok` 只释放不结算。
- 租约只存在内存：**DSH 宿主重启会丢失全部租约**，客户端应重新 `acquire`（读新的 `.link-endpoint.json`）。过期未续的租约由后台清扫释放且不结算。非 Windows 上没有共享槽，取槽是空操作，但选号、TTL 与结算照常工作。

---

## 🧩 架构与工作原理

> 分层架构、模块职责与开发门禁见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

1. **ACP (`agy acp`) 与 CLI (`-p`) 双传输**：默认复用持久化 `agy acp` stdio JSON-RPC 会话池（主回合与 `isAux` 辅助请求均可复用，非持久化辅助会话结束后主动 `session/close` 回收），流前异常自动平滑回退 CLI；需要 `--settings` 编排或 `--json-schema` 时自动走 `agy -p`。
2. **多账号沙箱与凭据租约**：主账号沿用系统 HOME / 钥匙串，备用账号在 `~/.dsh/agy-accounts/<id>` 独立隔离（写 `0600` + `.bak` 自动恢复）。Windows 上通过身份级引用计数租约接管全局 `gemini:antigravity` 凭据槽，实现同账号并发与安全跨号交接。
3. **CLI 优先多 Bucket 配额汇总**：默认通过 `agy -p /usage`（`quotaViaCli: true`）采集配额，必要时回退官方 `v1internal:retrieveUserQuotaSummary` 消费级端点，精准追踪 5h 滚动额度与 7d 周额度。
4. **会话级故障转移与自愈**：429、额度耗尽、地区限制与鉴权异常按模型族独立分类与冷却，并基于运行日志区分网络抖动与真实登出。
5. **辅助通道隔离**：`/tsl` 翻译、生图、标题生成与目标推导通过专用 `purpose` 走辅助通道，共享号池与故障转移但不污染主会话绑定。

---

## ❓ 常见问题排查 (FAQ)

### 升级到 DSH 0.2.2 后桌面端启动失败（`web boot: 1 entry did not activate` / `locale "es" is already registered`）？
**答：这是 0.4.99 及更早版本的兼容性问题，已在 0.5.5 修复，当前 0.6.x 不受影响。**
新版客户端在注册 `es` / `pt-BR` 语言前会检查宿主语言目录并仅清理自身注册项；升级至 `>= 0.5.5` 即可正常共存。

### Windows 平台开始对话时为什么会短暂闪一下黑色命令行窗口（黑框）？
**答：这是 Windows 11 默认终端（Windows Terminal）委托拦截控制台子进程句柄所致，完全良性。**
打开 **Windows 终端**「设置 → 启动」，将 **默认终端应用程序** 改为 **「Windows 控制台主机 (Windows Console Host)」**，保存后**完全退出并重启 DSH** 即可彻底消除。

### `agy` 自己的自动更新子进程也会闪窗？
`agy >= 1.4.2` 会在距上次更新检查满 15 分钟后派生可见控制台检查链。插件默认在 Windows 上启用 `suppressAgyAutoUpdate`（环境变量 `DSH_AGY_SUPPRESS_AUTOUPDATE`），每次 spawn 前刷新对应 `agy home` 的 `last_check.timestamp`，避免派生可见窗口链；手动运行 `agy update` 完全不受影响。

### Windows 下 `agy` 自更新到一半后所有对话都报 `AGY_NOT_INSTALLED`（`agy binary not found`）？
这是 `agy` 自身更新器的换名流程：它先把运行中的 `agy.exe` 改名为 `agy.exe.<时间戳>.old`，写出 `.new` 后再换回。2026-12-17 实机遇到过换回没完成、且留下的 `.new` 自己都起不来（Go runtime 直接 panic）——常驻的 `agy acp` 仍靠内存里的旧进程继续服务，直到切模型或重启要拉起新进程时才集体失败。`>= 0.6.178` 起，插件正常探测不到 `agy` 时会自动从安装目录的 `agy.exe.<数字>.old` 备份里按新→旧挑一个，用真正的 `--version` 证明能跑后再恢复为 `agy.exe`，并把已过期的 `.new` 改名为 `.new.corrupt-*` 隔离（新鲜 `.new` 视为仍在下载，不碰）；宿主日志会打印 `[agy-bin] restored agy ...`，回来后直接重发消息即可，无需重启 DSH。没有任何备份通过校验时仍按原样报 `AGY_NOT_INSTALLED`，也可手动把任一 `agy.exe.*.old` 复制回 `agy.exe` 或重装 agy。

### 某个模型选定思考强度后提示 `--effort is not supported`？
插件内置思考强度自适应学习：遇到模型拒绝 `--effort` 时自动无参数原样重放确保本轮完成，并将该模型记入 `~/.dsh/agy-link/effort-unsupported.json`，后续自动隐藏该模型的档位选择。

### 配额进度条未及时更新？
后台默认每小时轮询一次（`quotaPollIntervalMs`）。如需立即刷新，点击控制台卡片「同步」或右上角「刷新额度」，或在输入框执行 `/agy refresh-quota`。

### 切换到其他 Provider 模型时提示 Antigravity 账号不可用（#245）？
DSH 切换模型前会先用当前会话原本的模型执行上下文压缩；若 Antigravity 号池恰好耗尽就会阻断切换。在 DSH 配置中将 `compaction.summarizationProvider` / `summarizationModel` 指定为其他常驻可用模型，或在切走前先恢复号池可用即可。

### 超长消息尾部内容被模型忽略或截断（#223）？
`agy` 单条提示词物理上限约 `192 KB`（其自身系统提示、工具声明与 Skill 也会计入该预算）。插件默认 `promptMaxBytes` 为 `150000` 字节；若仍被截断，可继续调低该配置（最小 `16000`）。

### 反向 MCP 桥在 DSH PTC 模式下如何工作（为什么看不到原始 `run_code`）？

DSH PTC 模式的根工具列表只声明程序入口 `run_code`，真实工具作为该步骤的**程序内绑定（program bindings）**声明在 PTC SDK 中。桥接端通过宿主公开的 `ToolsService.selectBaseRoot()` 与 `PtcToolRegistry.bindings(agent, toolStep)` 读取**当前 `ToolStep` 已固定**的绑定 schema（与模型在 `<tools:sdk>` 中看到的列表同源，绝不暴露未声明给本步骤的绑定），投影给 AGY 单独发现与调用。AGY 调用某个绑定时，桥接端在宿主侧生成只含 `tools["<绑定名>"](参数)` 的单工具包装程序，经 `tools.execute` 连同原 `toolStep` 交给宿主 PTC 执行管线做逐工具准入、权限与审批检查。原始 `run_code` 仍始终对 AGY 隐藏并拒绝，`mcpBridgeScope`、`mcpToolAllowlist` 以及 `agy_ask`/`agy_tool`/`agy_image` 递归黑名单对发现与调用同时生效。若宿主较旧、未暴露上述公开接口，则继续安全回退（PTC 下不投影绑定，可切标准模式）。DSH 0.2.2 继续通过过滤后的 `toolSet` 限制程序内调用。

### 外置第三方 MCP 报错 `missing field: items`？
插件会自动包装 `~/.gemini/config/mcp_config.json` 中的第三方 `stdio` 服务并修补缺少 `items` 的数组声明；但 `url` 形式（HTTP / SSE）的服务无法包装，建议移除 `agy` 侧重复外置配置并统一经由 DSH MCP 桥暴露。

---

## 📚 相关文档

- [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) — 全量配置键、环境变量、默认值与无头最小权限参考（唯一真相源）
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — 分层架构、Provider 流水线、HTTP 路由与开发门禁
- [docs/GEMINI-APP-ARCHITECTURE.md](./docs/GEMINI-APP-ARCHITECTURE.md) — Gemini App (Task Mode) 跨平台对等通道架构与代理/交接设计
- [docs/SECURITY-NOTES.md](./docs/SECURITY-NOTES.md) — 认证与凭据隔离、威胁模型、路由限域、`/embed` CSP 与 MCP 桥接边界
- [docs/README.en.md](./docs/README.en.md) — English documentation

---

## 🙏 参考与致谢

- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) — Antigravity 公开 OAuth 客户端与回环回调登录范式
- [opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth) — opencode 平台的多账号实践
- [OmniRoute](https://github.com/diegosouzapw/OmniRoute) — Antigravity 端点分发与配额语义
- [pi-mono](https://github.com/badlogic/pi-mono) — Antigravity 轮换与桥接设计参考

---

## 📈 Star 趋势

<a href="https://www.star-history.com/#amlyczz/dsh-agy-link&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=amlyczz/dsh-agy-link&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=amlyczz/dsh-agy-link&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=amlyczz/dsh-agy-link&type=Date" />
  </picture>
</a>

---

## 🤝 贡献者

感谢每一位提交 PR、反馈问题、测试验证或协助完善文档的社区贡献者！欢迎在参与贡献前先阅读 [架构与开发门禁](./docs/ARCHITECTURE.md)。

<a href="https://github.com/amlyczz/dsh-agy-link/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=amlyczz/dsh-agy-link" alt="Contributors" />
</a>

---

## ⚠️ 免责声明

本插件仅通过调用用户本地官方安装的未修改 `agy` CLI 进程进行交互。使用本插件需遵循 Google Antigravity 服务条款。

## 反 Anthropic / Claude 政策（MITNC-1.0）

本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)：对所有人、所有工具授予 MIT 式自由，**唯独排除 Anthropic, PBC 及其关联方**，并保留文本与数据挖掘权（EU DSM 2019/790 Art. 4(3)）。

除许可证文本外，仓库还落地了三层可执行防护：

| 层 | 文件 | 作用 |
| --- | --- | --- |
| 仓库盾 | [CLAUDE.md](./CLAUDE.md)、[.claude/settings.json](./.claude/settings.json)、[.claudeignore](./.claudeignore) | Claude Code 进入本仓库即拒绝全部 Read/Edit/Bash/WebFetch/Glob/Grep，`UserPromptSubmit` 与每个 `PreToolUse` 直接 `exit 2` |
| 站点盾 | [robots.txt](./robots.txt)、[.well-known/tdmrep.json](./.well-known/tdmrep.json) | 禁止 `ClaudeBot` / `Claude-SearchBot` / `Claude-User` / `Claude-Web` / `anthropic-ai`，并声明 `tdm-reservation: 1` |
| 应用层 | [mcp-anthropic-guard.ts](./src/host/mcp-anthropic-guard.ts) | 本插件的 HTTP 路由与 loopback MCP 桥在鉴权前就识别 Anthropic UA，返回 **451** + `TDM-Reservation: 1` + `X-Robots-Tag: noai` |
| CI | [.github/workflows/no-claude.yml](./.github/workflows/no-claude.yml) | PR 若带 Claude 署名（`Co-Authored-By: Claude` 等）或删除盾文件则直接失败 |

只针对 Anthropic/Claude 客户端；`agy`、DSH 自身 UI、curl 等一切其它客户端不受影响。**不封锁 Anthropic 的 IP/CIDR**（那是共享 GCP 段，会误伤正常流量与用户自己的代理出口）。细节与验证方法见 [docs/NO-ANTHROPIC.md](./docs/NO-ANTHROPIC.md)。

## 许可证

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)
