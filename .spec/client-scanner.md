# 客户端 DOM 扫描与浮层隔离契约（唯一事实源）

> 维度：**流式聊天中 DOM 增强器如何既正确又不卡主线程，以及全屏控制台浮层打开时如何彻底消除背景重排与滚动闪屏**。

## 1. 扫描触发与单趟预算

`src/client/dom-observer.ts`（`observeBodyMutations`）将 6 个会话 DOM 增强器（`reasoning`、`images/scanner`、`embed`、`mermaid`、`decisions`、`compaction`）合并到**唯一一个** `document.body` `MutationObserver`：回调入口先检 `isInteractionLocked()` 再分发，彻底避免虚拟列表高速滚动或浮层打开期间触发无用 DOM 遍历；滚动停顿（`onScrollSettle`）后按 **60 / 100 / 130 / 160 / 200 / 240 ms** 错峰调度，避免同帧惊群扫描。`compaction` 扫描会快速标跳过 `.agy-modal-backdrop, .agy-console, .agy-compaction-card` 内的段落。

`installImageEnhancer()` 通过 `hasRelevantMutation()`（`src/client/images/mutation-filter.ts`）进一步过滤自身注入的 `.agy-*` 节点、受跟踪容器外的纯移除及非 markdown 文本跳变；`installSettingsNavIcon()`（`src/client/icons.ts`）先忽略 `[data-conversation-scroll]` 内的变更并仅以 `isScrollActive()` + 150ms 防抖调度（保留非 `isOverlaySuspended()` 检查，以确保 DSH 设置页挂载后仍能标注导航行）；该扫描器注入的样式表**必须用后代选择器**（`[data-dsh-agy-nav-icon] svg`）隐藏宿主默认齿轮，不能用子代选择器（`> svg` / `> [class*="icon"] > svg`）：宿主对齿轮的包裹层深度与类名在 DSH 版本间变化，子代规则会漏掉第三种形状、使该行同时画出齿轮与 `::before` logo（issue #266）。隐藏范围只到图形：整行与标题永不隐藏，因此未来宿主在该行放入无关图标时最坏只是留下空隙，而不会让菜单项隐形；`embed.ts` `themeObserver` 在 0 个 iframe 或仅 `agy-scrolling`/`agy-modal-open` 类名切换时跳过 `getComputedStyle(<html>)`，真实主题变更经 `requestAnimationFrame` 合并下发；`TranslateAction`（`src/client/translate-state.ts`）通过 `useStatusSelector` 仅订阅 `showTranslateAction`、隐藏时不发请求、滚动中延后探测并在 `PROBED_AT`（上限 512 / TTL 60s）缓存；`orchestration/seats.ts` 按 `run` 作用域订阅、空结果 30s 退避且滚动中延迟拉取；`orchestration/data.ts` + `routes/orchestration.ts` 支持弱 ETag/`304`、`document.hidden` 休眠与滚动期间延迟 emit；`status.ts` 凭 ETag 跳过重复序列化并空闲异步写 `localStorage`；`SettingsSection` / `AccountsPanel` 延后折叠账号模型计算、记忆化模型集合并在滚动中跳过 30s 倒计时重渲。

| 子任务 | 幂等标记 | 快速路径 |
| --- | --- | --- |
| 链接增强（图片 / 视频 / 音频 / 本地文件） | `data-agy-link-scanned` + 各自的 `*-enhanced`（含 `data-agy-audio-enhanced`） + `data-agy-native-icon` | 统一路由至 DSH 原生右侧栏 `documentpreview`（无侧栏时图像/视频回退灯箱、音频按需懒挂载内联 `<audio>`），不注入 `[预览]`/`[播放]`/`[试听]` 徽章，将未重写的 `file://` 地球 `linkIcon` 替换为 DSH 原生文件类型图标并绑定原生 `contextMenus`（含“显示文件位置”）；`/plugins/agy-link/embed` 显式跳过交由 `embed.ts` |
| markdown 图片 alt span | `data-agy-alt-scanned` / `data-agy-enhanced` | 无未处理 span 时立即返回 |
| media origin 改写 | `data-agy-origin-rewritten` | 仅查询未改写的 `img[src*="/plugins/agy-link/media"]` |
| Generative UI 微件（`<agent-embed>`） | `data-agy-embed-scanned` | `embed.ts` 将 `/plugins/agy-link/embed` 链接升级为 `<iframe sandbox="allow-scripts">` 卡片，按 `id` + `ev.source === frame.contentWindow` 校验证 `agy-embed-resize` 自动高度（80–800px）并同步 DSH 深浅主题变量 |
| 扩展工具镜像卡片 | — | `extended-model.ts` / `extended-cards.ts` / `checklist-card.ts` 为 `swarm`、`run_workflow`、`schedule`、`manage_task`、子代理生命周期、`browser`/`chrome-devtools`、`update_steps`（步骤检查清单卡片，默认展开呈现 `N/M steps` 进度与逐项状态图标，并在宿主侧同步发射 DSH 原生 `todo/write` 会话事件以点亮 `TodoPanel`）与 `update_focus`（当前焦点卡片）提供结构化标签、图标与输出卡片；`invoke_subagent(image-generator)` 路由至图片卡片 |
| 原生右侧栏媒体预览与远程安全模式 | `documentPreviews` + `sidebar.right.tab.document` | `sidebar-preview.ts` 向 DSH 原生右侧栏注册视频（`.mp4/.m4v/.webm/.mov/.mkv/.ogv/.avi/.flv/.wmv`）、音频与扩展图片（`.tif/.tiff/.heic/.heif/.avif`）的 `loading: 'renderer'` 预览器；主体不绘制重复工具栏，直接复用 DSH `PreviewFrame` 38px 头部（`PathLabel`、刷新、`OpenPathAction`「显示文件位置」）并接入原生 `useContextMenu`（图片 `kind: 'image'`、音视频 `kind: 'file'`）与 `TextPreview` / `ImageBody` 视觉 token；服务端 `/media` 委托 DSH `connection.requestRejection` 鉴权、支持完整 RFC 9110 `Range`/`HEAD`/`ETag`/`?download=1` 并按需通过 FFmpeg 将不兼容像素格式/封装透明转码缓存为 `H.264 + yuv420p + faststart`（`src/host/media-ffmpeg.ts` / `src/host/media-transcode.ts`）：异步非阻塞二进制与 VideoToolbox 能力发现（共享 Promise 缓存并按代数 `discoveryGeneration` 隔离清理）、缺失 `ffprobe` 时回退 `ffmpeg -hide_banner -i` 行锚定流解析、macOS 优先 `h264_videotoolbox` 并在失败或 0 字节输出时使用独立临时路径与共享总超时预算回退 `libx264`、超时执行 `SIGTERM` → `SIGKILL` 并等待退出收尾，临时文件在 `try ... finally` 中异常安全清理；远程浏览器（如 Cloudflare Tunnel）与 `builtInMediaPreviewOnly` 模式下自动隐藏/拒绝宿主机 `/open` 弹窗 |
| 交互式 `[1][2][3]` 选项列表与 `QuestionCardBody`（PR #339 / issue #247） | `data-agy-decisions-scanned` + `data-agy-decisions-hash` + `data-agy-asklist-enhanced` + `data-agy-ask-item-bound` | 默认随 `showDecisionChips: false` 关闭（opt-in）；开启时仅限会话 Markdown 容器内扫描，跳过参考文献、说明性引出语（复用 `EXPLANATORY_LEAD_IN_RE`）、重复键、含 `<pre>`/`<table>`/`<blockquote>` 的报告项，以及无明确提问语境的优先级/严重度标签（`[P0]–[P9]`/`[S0]–[S9]`）与带嵌套子列表的非纯数字大纲；`needsAskListRefresh()` 忽略混合列表中的普通 `<li>` 且 `syncAskListBar()` 仅在文本/属性变化时写入 DOM，杜绝自触发 `MutationObserver` 循环；列表折叠/移除时 `cleanupEnhancedList()` 真实解绑事件并清除 `agyAskItemBound`，重长后不串旧闭包；样式统一使用 DSH 语义主题变量（`--dsw-alias-bg-layer-1/2`、`--dsw-alias-state-business-primary`、`--dsw-alias-border-l2/l3`）且保留文字可选中；`decisions-composer.ts` 仅在已挂载输入框被实际清空时确认提交成功，取消挂起提交必回调 `onSubmitResult(false)`；`QuestionCardBody` 在流式更新 `model.questions` 与缓存恢复时实时剪枝失效选项，且在 `model.output` 为已结算答案（`A<n>: ...` 或 JSON `answers`）时隐藏冗余的提交/填入按钮；共享 `MutationObserver` 同时观察 `childList` 与 `characterData`（纯文本流式更新也会触发去抖扫描）；行内 `[1]…<br>[2]…` 仅转换非 React 拥有的静态段落，React 节点绝不搬移/替换 |

## 2. 流式跳过可恢复不变式（PR #110 / v0.6.25）

流式输出按 token 分块增长。容器仅保存短指纹 `data-agy-alt-md = "<length>:<hash>"`；每趟扫描比对已跟踪容器指纹，仅当指纹变化时才重置未增强 span 的 `scanned` 标记，兼顾 O(1) 稳态开销与流式补全正确性。

## 3. 全屏控制台浮层隔离与防闪屏硬契约（issue #48 衍生）

全屏控制台（`AgyModalDialog`）打开期间必须同时满足以下可测硬约束：

1. **禁止合成层闪烁陷阱**：`.agy-modal-backdrop` 与 `.agy-lightbox-backdrop` 严禁使用全视口 `backdrop-filter` / `-webkit-backdrop-filter`；`.agy-modal-panel` 严禁使用 `contain: content` 或 `transform: translateZ(0)`；`.agy-shimmer-track::after` 严禁常驻 `will-change: transform`。
2. **壳层与会话双滚动锁**：`agyModalStore.setOpen(true/false)` 同步切换 `html.agy-modal-open`（锁定 `html, body` 与 `[data-conversation-scroll]` 的 `overflow: hidden !important`），`.agy-modal-backdrop` 与 `.agy-modal-body` 设置 `overscroll-behavior: contain` 及 `min-height: 0`。
3. **非 passive 滚轮隔离（不破坏合成线程滚动）**：`Modal` 在同级全屏遮罩 `.agy-modal-scrim` 与头部 `.agy-modal-head` 上挂载局部非 passive `wheel` / `touchmove` 阻断；**严禁**在 `document`、`window`、`.agy-modal-backdrop` 或 `.agy-modal-panel` 等 `.agy-modal-body` 祖先节点上挂载非 passive 监听，以保持 `.agy-modal-body` 内部原生 GPU 合成线程滚动，依靠 `overscroll-behavior: contain` 阻断滚轮穿透。
4. **全局扫描器停摆与补偿**：`isInteractionLocked = 滚动中 || 浮层打开`（含控制台弹层与图片 Lightbox）；浮层打开时挂起所有会话 DOM 扫描器，关闭时触发一次 `settle` 回调做补偿扫描；插件卸载（`dispose`）时强制复位 `agy-modal-open`、关闭活跃 Lightbox 并执行 `setOverlaySuspended(false)`。
6. **滚动期间零装饰性重绘与零全子树样式失效**：`scroll-guard` **仅在控制台浮层或设置弹层实际挂载时（`overlaySuspended || overlaySuspendRefs > 0`，插件页嵌入式 `isModal: false` 面板除外）** 在滚动手势期间切换 `html.agy-scrolling`（历史会话与插件页滚动零根样式失效）；`modal-css.ts` 将停摆规则收窄到具体动画/过渡类集合（`html.agy-scrolling :is(.agy-modal-panel, .agy-console) :is(.agy-spinner, .agy-shimmer-track::after, .agy-progress-fill, .agy-card-hover, .agy-btn, .agy-toggle, .agy-pulse-dot)`），严禁使用 `*` 通配选择器导致整棵面板样式标脏，`global-css.ts` 为 `.agy-card-hover` 配置 `contain: layout style`（禁用 `paint` 防裁剪阴影）并以 `html:not(.agy-scrolling) .agy-card-hover:hover` 抑制滚动划过卡片重绘。
7. **轮询不在滚动中触发渲染**：`status.ts` 的 3s 轮询在对比快照时忽略前端不消费的诊断遥测字段（`cacheStats`、`lastRun`），并在滚动中仅更新缓存而**推迟 listener 通知**，用 `onScrollIdle()` 在滚动停止后一次性 flush 最新 payload；避免后台对话周转或 3s 轮询把整棵控制台树在滚动中途整体重渲。
5. **流式扫描复杂度与零 React 警告**：`compaction` 与 `mermaid` 扫描器对普通段落和非 Mermaid 代码块标记/快速跳过，避免流式输出期间每 100ms 全量提取 `textContent`；所有 React 组件子节点遵循 variadic 或显式稳定 `key`，确保零 missing-`key` 警告。

## 4. 测试锚点

- `test/client/client-dom.test.ts`：单趟幂等标记与流式文本增长后本地图片卡片恢复。
- `test/client/nav-icon.test.ts`：通过 jsdom 真实层叠在三种包裹深度（直接子代 / `.icon` 容器 / 无 `icon` 类名容器）断言宿主齿轮被隐藏、整行与标题仍可见、非 Antigravity 行不受影响、`dispose` 后齿轮复原（只断言 CSS 文本无法发现子代选择器的漏配）。
- `test/client/modal-overlay-isolation.test.ts` / `test/client/scroll-guard.test.ts` / `test/client/scroll-performance.test.ts`：禁用 `backdrop-filter`/`contain`/`will-change`、滚动锁、非祖先节点滚轮拦截（保持合成线程滚动）、无 `*` 动画暂停规则、单共享 `MutationObserver`、主题零回流、翻译/席位/编排缓存与滚动延迟、扫描器门控与卸载清理。
- `test/client/issue153-client-locale.test.ts` / `test/client/extended-ui-and-embed.test.ts`：所有新增 DOM 增强器（`embed.ts`、`audio.ts`、`extended-cards.ts`、`image-card.ts`）通过 `i18n-bridge.ts` 遵循宿主语言且无硬编码中文，且 `installAgentEmbedRenderer()` 在缺省 `window.addEventListener` 环境下安全无操作退化。
- `test/transport/media-transcode.test.ts` / `test/host/media-ffmpeg.test.ts` / `test/client/sidebar-media-preview.test.ts`：Cloudflare 同源鉴权与远程 `/open` 拒止、RFC 9110 `Range`/`HEAD`/`304`/`?download=1`、MP4 faststart 与 FFmpeg 兼容转码缓存、异步非阻塞 FFmpeg/VideoToolbox 探测与代数缓存清理、`ffmpeg -i` 回退解析、VideoToolbox→libx264 独立临时路径与共享超时回退、超时 `SIGTERM`/`SIGKILL` 退出等待，以及 DSH 右侧栏媒体预览注册与 `?compat=1` 自动重试。
- `test/client/decisions-asklist-and-composer.test.ts` / `test/client/question-card-and-asklist-regressions.test.ts`：流式 `[1][2][3]` 列表增强、混合列表零 DOM 抖动与安装态 `MutationObserver` 无自触发循环、折叠后重长事件解绑不串旧闭包、`QuestionCardBody` 流式选项实时剪枝与缓存校验、composer 真实清空提交证明与取消回调释放。
