# 测试策略与门槛（唯一事实源）

> 维度：**测试如何分层、按什么边界组织、什么算门禁**。目录职责表在 [../test/README.md](../test/README.md)，这里只写规则与命令。

## 1. 两级双环

| 环 | 何时 | 命令 | 目标耗时 |
| --- | --- | --- | --- |
| 内环（TDD 极速） | 每次改代码 | `npm run test:fast` / `npm run test:fast -- <关键字>` | 0.3–3s |
| 外环（回归门禁） | 提 PR / 发 tag / 大重构后 | `npm test` / `npm run test:coverage` | `scripts/run-tests.mjs` 有界并行 + `NODE_COMPILE_CACHE`（默认覆盖率 4 并发 / 常规 4–6 并发，禁用 `--test-concurrency=1`） |

`test:fast` 按 Git 变更映射到相关测试（`scripts/fast-test.mjs` 的 `COMPONENT_TEST_MAP` / `PREFIX_TEST_MAP`），并支持按关键字跨目录挑选、`--all` 跑全量文件。改动映射表时**必须**同时改源码路径与测试路径。

## 2. 领域划分（结构即契约）

测试目录**镜像 `src/` 的分层**：`common` / `domain` / `runtime` / `provider` / `host` / `transport` / `client` / `features/<子域>`，跨层回归进 `integration/`。

规则：

1. 新测试落**被测代码所属层**的目录；只有同时断言 ≥2 层协作的用例才进 `integration/`。
2. 单文件预算 600 行，由 `npm run lint:budget` 按 ratchet 强制（存量 25 个超限文件只能变小）；超了就按行为切分，共享夹具抽到 `test/helpers/`。
3. 命名 `<被测对象>.test.ts` 或 `<issue>-<主题>.test.ts`；领域目录内不重复领域名前缀。
4. 任何写盘测试必须走 `test/helpers/sandbox-env.ts`（或独立临时 `DSH_HOME`）隔离 `HOME` / 账号池，禁止触碰真实 `~/.dsh`。测试里直接调用 `os.homedir()` 的次数按文件只降不升（`scripts/hygiene-allowlist.json`）——取沙箱目录请用 `sandboxEnv` 传入的那个目录。
5. 新增目录要在 [../test/README.md](../test/README.md) 登记职责。
6. 关键新增回归锚点（2026-12）：`test/features/acp/acp-session-fork-and-notfound.test.ts`、`test/features/ecosystem/ecosystem-1524-parity.test.ts`、`test/features/quota/banked-resets-and-credits.test.ts`、`test/host/gemini-key-mode.test.ts`、`test/transport/http-contract-extras.test.ts`、`test/client/zfold-responsive-and-ui-consistency.test.ts`、`test/common/upstream-refusal.test.ts`（上游拒答判定的特征测试与单一来源守卫）、`test/common/in-flight.test.ts`（在途去重原语）、`test/integration/lint-ratchets.test.ts`（门禁脚本临时目录进程内自测；真实仓库校验直接走 `lint:arch` / `lint:budget`）、`test/helpers/fake-agy-inproc.ts`（`FAKE_AGY` 进程内镜像，避免每个 Turn 启动 Node 子进程；`adapter-stream.test.ts` 保留 1 条真实子进程冒烟测试）。

## 3. 门禁

| 门禁 | 命令 | 覆盖 |
| --- | --- | --- |
| 类型 | `npm run check` | `tsc --noEmit` |
| 架构方向 | `npm run lint:arch` | 硬规则：client 只依赖 common、common 是叶子、domain/runtime 依赖方向、host 不依赖 index、无 import 环。分层 ratchet：`provider→host`、`features→host`、`provider→features` 的运行时 import 与 `import type` 数只降不升（`scripts/arch-ratchet.json`） |
| 体积与卫生 ratchet | `npm run lint:budget`（含 `check-hygiene.mjs`，亦可单独 `npm run lint:hygiene`） | 源文件 ≤600 行；具名顶层函数**与类方法** ≤120 行，覆盖全部 `src/`；通用名文件（`helpers` / `shared` / `misc` / `extra-ops` / `utils`）不得新增；测试文件 ≤600 行；无语句的 `catch` 与测试直连 `os.homedir()` 按文件只降不升 |
| 构建 | `npm run build` | tsdown 产物 |
| 全量回归 | `npm test` | `test/**/*.test.ts` |
| 覆盖率 | `npm run test:coverage` | 行 85% / 分支 80% / 函数 80% |

`npm run verify` = check + arch + budget + build + test，是发版前的最小完整集合。

**ratchet 机制（三个脚本一致）**：清单里的上限只降不升。缩小某项后执行对应脚本的 `--ratchet` 锁定收益；`--ratchet` 拒绝上调任何条目，也拒绝为**新增**的超限项建立条目（新出现的超限必须拆分，而不是登记后放过），并自动删除已消失或已回到预算内的条目。`--init` 仅在清单文件不存在时可用一次。门禁脚本自身由 `test/integration/lint-ratchets.test.ts` 验证：在临时目录里故意制造每一类违规确认会红，并端到端验证「只降不升、绝不新增」（真实仓库本身直接由 `npm run lint:arch` / `npm run lint:budget` 门禁校验，不在 `npm test` 里重复扫描）。

- 新增代码若造成任何超限（文件 >600 行、函数/类方法 >120 行、新通用名文件、测试文件 >600 行、新文件出现吞错 `catch` 或测试直连 `homedir()`），**禁止手工上调或新增清单条目，也禁止靠删注释腾空间**——`--ratchet` 工具本身也不会代劳。
- 超限时按「纯函数 → 无状态分支 → 有状态协作」抽出**以职责命名**的独立模块（不是 `xxx-helpers.ts`），并保证 `check` / `lint:arch` / `lint:budget` / `build` / `test` 全绿。

## 4. 反模式

- **禁止**在红绿循环里直接跑 `npm test`（1100+ 用例，反馈太慢）——用内环。
- **禁止**为通过测试而放宽断言或加 `skip`；失败先判断是回归还是用例过期，再改一边。
- **禁止**在 `client/` 里用源码字符串匹配代替真实渲染断言（已有 `helpers/client-render.ts` 的 SSR 渲染可用）。
- **禁止**在测试里复制实现逻辑（例如把状态机判据重写一遍）；断言行为与不变量，不对内部结构做镜像。
- **禁止**在 `npm test`、`npm run test:coverage` 或 CI 中加 `--test-concurrency=1`（`test:coverage` 使用有界并行 `--test-concurrency=4`）。
- **禁止**在测试里用盲等 `setTimeout` 代替 `waitUntil` 或 `t.mock.timers`；彼此独立的慢异步用例标 `{ concurrency: true }`。
- **禁止**新增零运行时 import 的 `readFileSync('src/...')` 正则测试来检查样式、文案或路由（应写行为/SSR 测试），也禁止在 `npm test` 里重复运行全仓 lint 门禁脚本。
