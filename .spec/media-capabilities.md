# 多模态媒体与深度研究能力（`agy_media` / `agy_research` / 跨池生图溢出）

> 维度：**如何正交暴露视频（Veo）、音乐（Lyria）、语音合成（TTS）、深度研究（Deep Research）及跨池生图，同时守住零静默扣费、按能力桶隔离、防封号同出口串行与反向 MCP 桥不递归的红线**。

## 1. 核心架构与三轴正交边界

1. **按运行形态分层，不做伪正交 7 合 1**：
   - **声明式媒体生成**（`image` / `video` / `music` / `tts`）：落盘二进制产物，全部经过 `verifyMediaArtifact()`（PNG/JPEG/WebP/GIF/BMP、MP4/WebM/MOV、WAV/MP3/OGG/FLAC 魔数硬校验 + 下载目录 `.crdownload`/`.part` 过滤与字节稳定性校验）。
   - **长周期异步作业**（`video` / `music` / `deep_research`）：持久化在 `<stateDir>/media-jobs.json`（`MediaJobStore`，`0o600`，最多保留 100 条，淘汰优先清终态任务保留运行中任务），默认等待 `mediaSyncWaitMs`（25s）未完成即返回 `jobId`，支持跨 DSH 重启继续 `status` 轮询或 `cancel`，绝不阻塞主会话循环。
   - **产物目录**：默认写至 `services.mediaDir()/generated`（或 `mediaOutputDir`），天然落在 `collectWorkspaceRoots` 白名单内，直接复用既有 DSH 右侧栏、Lightbox `<video>` 播放器与 `<audio>` 增强卡片。

2. **两级成本闸门（Cost Gate — `src/domain/media/cost-policy.ts`）**：
   - **Tier S（存量订阅池，边际成本 0）**：`agy_oauth`（生图）、`gemini_app`（Chat 模式生图 / Veo / Lyria / Deep Research）。
   - **Tier P（按量付费 API Key 池）**：`gemini_api_key`（`v1beta` REST：Imagen / Gemini Image、Veo `:predictLongRunning`、Lyria & Deep Research `v1beta/interactions`、TTS `generateContent` + 自动 PCM16 → RIFF WAV 封装）。
   - **硬边界**：免费订阅池耗尽或失败时，**默认严禁静默溢出到 `gemini_api_key`**（返回 `PAID_FALLBACK_BLOCKED`）；仅当以下任一条件成立时才放行 Tier P：
     1. 配置显式开启 `paidMediaFallback: true`（或环境变量 `DSH_AGY_PAID_MEDIA_FALLBACK=true`）；
     2. `authMode === 'gemini_api_key'`；
     3. 单次调用显式指定 `backend: 'gemini_api_key'`。
   - `UI_SELECTOR_DRIFT` 与 `TAKEOVER_REQUIRED`（如 `NSSavePanel` 弹出）属于桌面环境故障，**即使开启 `paidMediaFallback` 也绝不向付费 API Key 溢出**。

3. **多账号局部轮换与按能力桶冷却（`src/domain/media/bucket-cooldown.ts`）**：
   - `GeminiAppAccount.capabilityCooldowns` 与 `StoredGeminiKey.capabilityCooldowns` 按能力桶独立记录冷却；单能力 429 只冷却该桶，不影响 Task/Chat 对话或其他媒体能力。
   - 中转站自定义 `baseUrl` 返回 `404`/`501`（`ENDPOINT_UNSUPPORTED`）或 Free Tier Key 返回 `BILLING_REQUIRED` 时，仅标记该 Key 对该能力不支持（TTL 1h / 6h），**绝不写入 Key 全局冷却**。
   - 局部轮换通过 `avoidIds` 进行，**绝不移动**主对话粘性指针（`activeAccountIds` / `activeAccountId` / `activeKeyId`）。
   - 命中 `TOS_VIOLATION` 立即熔断终止所有跨号与跨后端重试。

## 2. Gemini App Chat 模式驱动与防封并发

- **双平台差异显式建模**：
  - **macOS（`com.google.GeminiMacOS`，原生 AppKit/SwiftUI）**：`src/runtime/gemini-app/macos-chat-ax.ts` 基于实测 `AXIdentifier`（`chat-input-mode-ask` / `chat-input-mode-assign`）切换 Chat 模式，使用统一工具菜单（`添加文件和工具` / `Add files and tools`），并提供 AX 原生对话文本读取、`Start research` 自动确认与 `NSSavePanel` sheet 识别（检测到弹窗立即返 `TAKEOVER_REQUIRED` 而不卡死前台）。
  - **Windows（`Gemini.exe`，Electron/Angular）**：`src/runtime/gemini-app/windows-chat-media.ts` 通过 `ensureWindowsIsolatedDownloadPrefs()` 在隔离 Profile 的 Chromium `Default/Preferences` 中写入专属 `download.default_directory` 与 `prompt_for_download: false`，杜绝多号下载串味与 `#32770` 保存框阻塞。
  - **代理隔离**：隔离 Windows Profile 启动时直绑各自 `proxyUrl`，`GeminiAppHostService` 跳过覆写共享 `DynamicProxyGateway`。
- **出口 × 实例双维并发锁（`EgressConcurrencyCoordinator`）**：
  - 同一有效出口（`proxyUrl` 或 `direct`）严格串行并带起点抖动（防同 IP 多号并发风控）；
  - 同一物理桌面窗口实例严格串行（防单窗口 UIA/AX 抢焦点）；
  - 不同代理出口 × 不同物理实例（独立 Windows Profile 或 Remote Worker）允许真并行。

## 3. 对外暴露面与反向 MCP 桥不递归契约

- **双层门控按需注册（实验性默认关闭 × Cost-Gate 已授权后端）**：
  - `mediaTool`（`agy_media`）与 `researchTool`（`agy_research`）均为实验性 opt-in 开关，**默认 `false`**（并在设置页「功能 → 实验性功能」提供显式开关；当配置了 Gemini API Key 且非独立 `gemini_api_key` 模式时按需展开 `paidMediaFallback` 付费兜底开关）。
  - 即使手动开启，宿主注册仅在 `hasAuthorizedBackendFor(...)` 为真时生效（`agy_image` 在无 `agy` 二进制时亦按 `hasAuthorizedBackendFor('image')` 判定）：未开启 Gemini App 且未授权付费 API Key 时绝不向模型暴露调不通的工具，零上下文 token 占用；`routingBus` 或配置变更时热同步并通知 MCP 桥 `noteToolsChanged()`。
- **反向 MCP 桥开放策略（`src/common/bridge-tools.ts`）**：
  - `agy_image` / `agy_ask` / `agy_tool` 保留在 `INTERNAL_TOOL_NAMES`（防止 `agy → MCP → agy` 递归）；
  - `agy_media` 与 `agy_research` 后端仅走 `gemini_app` / `gemini_api_key`，**永不拉起 `agy`**，因此有意不加入 `INTERNAL_TOOL_NAMES`，使 Antigravity 模型自身在用户显式启用并具备已授权后端时也可经反向 MCP 桥调用 Veo / Lyria / TTS / Deep Research。
- **斜杠命令**：`/agy video`（支持附带聊天图片作为 I2V 参考图）、`/agy music`、`/agy tts`、`/agy research`、`/agy media-jobs [list|status|cancel]`，以及 `/agy image --backend <auto|agy_oauth|gemini_app|gemini_api_key>`（显式人工触发，直接可用且依然严格遵守 Cost Gate）。

## 4. 测试锚点

- `test/domain/media-routing-and-concurrency.test.ts`：Cost Gate、错误分类、`GeminiAppPool`/`GeminiKey` 按能力桶隔离、`EgressConcurrencyCoordinator` 双维锁。
- `test/runtime/gemini-api-media-client.test.ts`：`v1beta` Image / TTS（PCM16→WAV）/ Veo LRO / Lyria & Deep Research Interactions、Header 鉴权不泄密、404/403/429/TOS 分类。
- `test/runtime/gemini-app/chat-media-drivers.test.ts`：macOS `chat-input-mode-ask` + `NSSavePanel` 识别、Windows 隔离下载 Preferences 写入、Remote Worker 透传。
- `test/features/media/orchestrator-and-service.test.ts`：魔数校验与 `.crdownload` 跳过、`MediaJobStore` 持久化与淘汰、瀑布流局部轮换、异步 Veo Job、`GeminiAppMediaBackend` 端到端与 `ImageService` 跨池溢出（TOS 不溢出）。
- `test/host/media-tools-and-commands.test.ts`：工具执行与 Markdown 输出、反向 MCP 桥放行与递归阻断矩阵、斜杠命令分词与图片附件门控、配置环境变量解析。
