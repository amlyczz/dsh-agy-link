#!/usr/bin/env node
/**
 * fast-test.mjs — TDD 极速反馈运行器 (Fast TDD Loop)
 * 内环（TDD 极速环，0.3~3 秒）：
 * 1. 自动根据 Git 变更检测受影响的测试用例，秒级极速反馈；
 * 2. 支持精准模块/目录前缀映射，直接运行关联测试文件；
 * 3. 避免在红绿重构与日常开发中直接运行全量慢速测试套件。
 */
import { execSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { globSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const TEST_DIR = join(ROOT, 'test')

const COMPONENT_TEST_MAP = {
  // Repository gates: editing a gate script or one of its ceilings must re-run
  // the gate self-tests (real tree green, every rule red on a throwaway tree).
  'scripts/check-architecture.mjs': ['test/integration/lint-ratchets.test.ts'],
  'scripts/check-budgets.mjs': ['test/integration/lint-ratchets.test.ts'],
  'scripts/check-hygiene.mjs': ['test/integration/lint-ratchets.test.ts'],
  'scripts/arch-ratchet.json': ['test/integration/lint-ratchets.test.ts'],
  'scripts/budgets-allowlist.json': ['test/integration/lint-ratchets.test.ts'],
  'scripts/hygiene-allowlist.json': ['test/integration/lint-ratchets.test.ts'],
  // Upstream refusals (TOS / VALIDATION_REQUIRED) have one home; every alias
  // must keep answering the same way for every consumer.
  'src/common/upstream-refusal.ts': ['test/common/upstream-refusal.test.ts'],
  'src/common/pool-health.ts': ['test/common/upstream-refusal.test.ts', 'test/host/auth-flag.test.ts', 'test/host/auth-jitter.test.ts', 'test/domain/phase1-pool-quota-warmup-catalog.test.ts'],
  'src/common/types/diagnostics.ts': ['test/common/upstream-refusal.test.ts', 'test/common/rate-limit-classify.test.ts', 'test/common/failure-log-tail.test.ts'],
  'src/common/types/failures.ts': ['test/common/upstream-refusal.test.ts', 'test/common/rate-limit-classify.test.ts', 'test/host/auth-jitter.test.ts'],
  'src/features/warmup/policy.ts': ['test/common/upstream-refusal.test.ts', 'test/features/warmup/warmup.test.ts'],
  'src/features/warmup/probe.ts': ['test/common/upstream-refusal.test.ts', 'test/features/warmup/warmup.test.ts'],
  'src/index.ts': ['test/integration/lifecycle.test.ts', 'test/host/services.test.ts'],
  'src/host/services.ts': ['test/host/services.test.ts', 'test/host/config-cache.test.ts', 'test/transport/http-contract-*.test.ts'],
  'src/host/adapter.ts': ['test/provider/adapter-*.test.ts', 'test/host/session-view.test.ts'],
  'src/host/plan-tier-reverify.ts': ['test/features/quota/plan-tier-reverify.test.ts'],
  'src/features/quota/refresh.ts': ['test/features/quota/plan-tier-reverify.test.ts', 'test/features/acp/acp-plan-tier.test.ts'],
  'src/host/dsh-goal.ts': ['test/integration/dsh-goal.test.ts', 'test/provider/adapter-stream.test.ts', 'test/host/host-tools.test.ts'],
  'src/host/dsh-ask.ts': ['test/host/dsh-ask.test.ts', 'test/provider/mapper-ask.test.ts', 'test/provider/adapter-ask.test.ts'],
  'src/provider/notices.ts': ['test/host/dispatch-notice.test.ts', 'test/provider/pool-reset-wait.test.ts', 'test/provider/issue101-slot-failover.test.ts'],
  'src/host/agy-slash-commands.ts': ['test/integration/agy-slash-commands.test.ts'],
  'src/host/host-tools.ts': ['test/host/host-tools.test.ts', 'test/integration/dsh-goal.test.ts'],
  'src/provider/mapper/text-format.ts': ['test/provider/mapper.test.ts'],
  'src/domain/accounts/quota-exhaustion.ts': ['test/domain/quota-exhaustion.test.ts', 'test/domain/pool.test.ts'],
  'src/features/acp/settle.ts': ['test/features/acp/acp-transient-banners.test.ts', 'test/features/acp/acp-async-hold-and-wakeup-race.test.ts'],
  'src/features/acp/bg-hold.ts': ['test/features/acp/acp-async-hold-and-wakeup-race.test.ts', 'test/features/acp/acp-schedule-release.test.ts', 'test/features/acp/acp-active-work-protection.test.ts'],
  'src/features/acp/bg-hold-tracker.ts': ['test/features/acp/acp-async-hold-and-wakeup-race.test.ts', 'test/features/acp/acp-async-hold-false-positives.test.ts'],
  'src/features/acp/bg-hold-fs.ts': ['test/features/acp/acp-async-hold-and-wakeup-race.test.ts', 'test/features/acp/acp-async-hold-false-positives.test.ts'],
  'src/host/active-runs.ts': ['test/host/session-view.test.ts'],
  'src/host/session-view.ts': ['test/host/session-view.test.ts', 'test/transport/http-contract-status-routes.test.ts', 'test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/provider/prompt.ts': ['test/provider/adapter-*.test.ts', 'test/provider/model-switch-stale-bindings.test.ts'],
  'src/provider/prompt-binding.ts': ['test/provider/adapter-aux-isolation.test.ts', 'test/provider/adapter-continuation.test.ts', 'test/provider/adapter-prompt.test.ts', 'test/provider/model-switch-stale-bindings.test.ts', 'test/provider/context-transfer-handover.test.ts'],
  'src/provider/stale-model-bindings.ts': ['test/provider/model-switch-stale-bindings.test.ts'],
  'src/provider/live-last-request.ts': ['test/provider/review-prompt-truncation.test.ts'],
  'src/provider/prompt-budget.ts': ['test/provider/prompt-budget.test.ts'],
  'src/host/models.ts': ['test/host/models.test.ts', 'test/domain/models/catalog-merge.test.ts', 'test/domain/model-support-ineligibility.test.ts'],
  'src/domain/models/catalog-merge.ts': ['test/domain/models/catalog-merge.test.ts', 'test/host/models.test.ts'],
  'src/host/quota.ts': ['test/features/quota/quota-*.test.ts', 'test/domain/domain-quota.test.ts'],
  'src/host/pool.ts': ['test/domain/pool.test.ts', 'test/host/pool-auth.test.ts'],
  'src/host/pool-auth.ts': ['test/host/pool-auth.test.ts', 'test/transport/http-contract-*.test.ts'],
  'src/host/oauth.ts': ['test/host/pool-auth.test.ts', 'test/features/quota/quota-*.test.ts'],
  'src/host/sessions.ts': ['test/host/sessions.test.ts'],
  'src/host/runner.ts': ['test/runtime/cross-platform.test.ts', 'test/runtime/proxy-keychain.test.ts'],
  'src/host/boot-hygiene.ts': ['test/runtime/boot-hygiene.test.ts'],
  'src/host/config-cache.ts': ['test/host/config-cache.test.ts', 'test/host/services.test.ts'],
  'src/host/credential-slot.ts': ['test/host/credential-slot.test.ts', 'test/host/external-disk-sign-in.test.ts', 'test/features/acp/acp-auth-heal-and-wsl-tokens.test.ts', 'test/provider/issue101-slot-failover.test.ts'],
  'src/host/agy-log.ts': ['test/host/auth-jitter.test.ts', 'test/provider/failure-classifier.test.ts'],
  'src/host/agy-usage.ts': ['test/host/agy-usage.test.ts'],
  'src/host/agy-acp-tier.ts': ['test/features/acp/acp-plan-tier.test.ts', 'test/features/quota/quota-cli-usage.test.ts'],
  'src/common/plan-tier.ts': ['test/domain/plan-tier-and-duplicates.test.ts', 'test/domain/plan-override.test.ts', 'test/features/quota/quota-weekly-window-filing.test.ts', 'test/integration/slice3-ssh-tier-143-145-152.test.ts', 'test/features/acp/acp-plan-tier.test.ts'],
  'src/host/parser.ts': ['test/host/parser.test.ts', 'test/provider/mapper.test.ts'],
  'src/host/mcp-bridge.ts': ['test/host/mcp-bridge-registry-and-agent.test.ts', 'test/host/mcp-config-restore-retry-379.test.ts', 'test/host/mcp-ready-disposal.test.ts', 'test/host/mcp-bridge-call-id.test.ts', 'test/host/mcp-bridge-call-rebind.test.ts', 'test/host/user-questions-bridge.test.ts'],
  'src/host/mcp-registry.ts': ['test/host/mcp-config-restore-retry-379.test.ts', 'test/host/mcp-bridge-registry-and-agent.test.ts', 'test/host/mcp-sanitize-doctor.test.ts'],
  'src/host/mcp-registry-prune.ts': ['test/host/mcp-config-restore-retry-379.test.ts', 'test/host/mcp-bridge-prune.test.ts'],
  'src/common/json-config-file.ts': ['test/host/mcp-config-restore-retry-379.test.ts', 'test/features/ecosystem/mcp-config-sync-unreadable-379.test.ts'],
  'src/host/mcp-bridge-dispatch.ts': ['test/host/mcp-bridge-registry-and-agent.test.ts', 'test/host/mcp-bridge-call-rebind.test.ts'],
  'src/host/mcp-ptc.ts': ['test/host/mcp-ptc.test.ts', 'test/host/mcp-bridge-call-rebind.test.ts'],
  'src/host/bridge-steps.ts': ['test/host/mcp-bridge-registry-and-agent.test.ts', 'test/host/mcp-bridge-call-rebind.test.ts'],
  'src/host/hooks-registry.ts': ['test/host/user-questions-bridge.test.ts'],
  'src/host/user-questions-bridge.ts': ['test/host/user-questions-bridge.test.ts'],
  'src/host/ask-bridge-mount.ts': ['test/host/user-questions-bridge.test.ts', 'test/integration/lifecycle.test.ts'],
  'src/host/media-route.ts': ['test/transport/media-route.test.ts'],
  'src/host/recording.ts': ['test/provider/adapter-*.test.ts'],
  'src/host/oneshot.ts': ['test/integration/v02.test.ts', 'test/features/quota/quota-failover-alignment.test.ts', 'test/features/image/slash-bridge-and-image-tool.test.ts', 'test/features/btw/btw.test.ts'],
  'src/host/oneshot-files.ts': ['test/integration/v02.test.ts', 'test/integration/phase2-backend.test.ts'],
  'src/host/cli-slot-gate.ts': ['test/host/credential-slot.test.ts', 'test/host/external-disk-sign-in.test.ts'],
  'src/host/gemini-key-pool.ts': ['test/host/gemini-key-pool.test.ts', 'test/transport/http-contract-extras.test.ts'],
  'src/host/gemini-key-store.ts': ['test/host/gemini-key-mode.test.ts', 'test/host/gemini-key-pool.test.ts'],
  'src/host/routing-sync.ts': ['test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/host/quota-poller.ts': ['test/features/quota/quota-*.test.ts'],
  'src/host/btw-command.ts': ['test/features/btw/btw.test.ts'],
  'src/client/scroll-guard.ts': ['test/client/scroll-guard.test.ts', 'test/client/scroll-performance.test.ts', 'test/client/modal-overlay-isolation.test.ts'],
  'src/client/dom-observer.ts': ['test/client/scroll-performance.test.ts', 'test/client/client-dom.test.ts'],
  'src/client/embed.ts': ['test/client/extended-ui-and-embed.test.ts', 'test/client/scroll-performance.test.ts'],
  'src/client/icons.ts': ['test/client/nav-icon.test.ts', 'test/client/scroll-performance.test.ts', 'test/client/console-flicker-guard.test.ts'],
  'src/client/modal-css.ts': ['test/client/modal-overlay-isolation.test.ts', 'test/client/console-flicker-guard.test.ts'],
  'src/client/responsive-css.ts': ['test/client/zfold-responsive-and-ui-consistency.test.ts'],
  'src/client/health.ts': ['test/client/zfold-responsive-and-ui-consistency.test.ts', 'test/client/status-consistency.test.ts'],
  'src/client/status.ts': ['test/client/scroll-performance.test.ts', 'test/client/status-consistency.test.ts', 'test/client/client-dom.test.ts'],
  'src/client/translate-state.ts': ['test/client/scroll-performance.test.ts', 'test/client/client-dom.test.ts', 'test/client/translation-client.test.ts'],
  'src/client/btw.ts': ['test/client/btw-client.test.ts'],
  'src/client/btw-card.ts': ['test/client/btw-client.test.ts'],
  'src/common/config.ts': ['test/common/config-precedence.test.ts', 'test/common/config-docs-consistency.test.ts'],
  'src/common/config-coercers.ts': ['test/common/config-precedence.test.ts'],
  'src/common/routing-types.ts': ['test/domain/waterfall-scheduler.test.ts', 'test/host/gemini-key-mode.test.ts'],
  'src/common/credential-order.ts': ['test/domain/waterfall-scheduler.test.ts', 'test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/common/routing-bus.ts': ['test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/domain/accounts/waterfall.ts': ['test/domain/waterfall-scheduler.test.ts', 'test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/domain/accounts/unified-waterfall.ts': ['test/domain/waterfall-scheduler.test.ts', 'test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/domain/accounts/account-mutations.ts': ['test/domain/waterfall-scheduler.test.ts', 'test/features/quota/banked-resets-and-credits.test.ts'],
  'src/provider/waterfall-diagnostics.ts': ['test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/provider/attempt-settings.ts': ['test/provider/waterfall-runtime-closed-loop.test.ts'],
  'src/common/pool-types.ts': ['test/host/models.test.ts', 'test/domain/model-support-ineligibility.test.ts', 'test/domain/pool.test.ts'],
  'src/common/timeouts.ts': ['test/transport/route-guard.test.ts', 'test/client/client-api.test.ts'],
}

const PREFIX_TEST_MAP = [
  ['src/common/types/', ['test/provider/failure-classifier.test.ts', 'test/common/rate-limit-classify.test.ts', 'test/common/network-backoff.test.ts']],
  ['src/domain/accounts/', ['test/domain/pool.test.ts', 'test/domain/model-support-ineligibility.test.ts', 'test/domain/single-account-per-family.test.ts']],
  ['src/domain/keys/', ['test/host/gemini-key-pool.test.ts', 'test/domain/waterfall-scheduler.test.ts']],
  ['src/domain/credentials/', ['test/host/credential-slot.test.ts', 'test/host/credential-backup.test.ts', 'test/host/external-disk-sign-in.test.ts', 'test/features/acp/acp-auth-heal-and-wsl-tokens.test.ts', 'test/provider/issue101-slot-failover.test.ts']],
  ['src/domain/quota/', ['test/domain/domain-quota.test.ts', 'test/features/quota/quota-*.test.ts', 'test/transport/status-argon-filter.test.ts']],
  ['src/features/quota/', ['test/features/quota/quota-*.test.ts', 'test/domain/domain-quota.test.ts', 'test/host/external-disk-sign-in.test.ts']],
  ['src/features/warmup/', ['test/features/warmup/warmup.test.ts', 'test/transport/http-contract-*.test.ts']],
  ['src/features/translation/', ['test/features/translation/translate.test.ts']],
  ['src/features/btw/', ['test/features/btw/btw.test.ts']],
  ['src/features/image/', ['test/features/image/image.test.ts', 'test/features/image/image-cli.test.ts']],
  ['src/features/ecosystem/', ['test/features/ecosystem/ecosystem.test.ts', 'test/features/ecosystem/mcp-config-sync-unreadable-379.test.ts', 'test/transport/http-contract-*.test.ts']],
  ['src/features/subagent/', ['test/features/subagent/subagent-tracker.test.ts', 'test/features/acp/acp-early-binding-and-bg-wait.test.ts']],
  ['src/features/acp/', ['test/features/acp/*.test.ts', 'test/host/host-branches.test.ts']],
  ['src/features/background/', ['test/features/background/*.test.ts', 'test/features/acp/acp-async-hold-and-wakeup-race.test.ts']],
  ['src/features/orchestration/', ['test/orchestration.test.ts']],
  ['src/provider/mapper/', ['test/provider/mapper.test.ts']],
  ['src/provider/mirror/', ['test/provider/mirror-tool.test.ts', 'test/client/run-code-view.test.ts']],
  ['src/provider/', ['test/provider/adapter-*.test.ts', 'test/provider/failure-classifier.test.ts', 'test/host/models.test.ts', 'test/host/host-branches.test.ts']],
  ['src/runtime/agy/db/', ['test/runtime/agy-db.test.ts', 'test/runtime/agy-db-extract.test.ts']],
  ['src/runtime/agy/', ['test/runtime/cross-platform.test.ts', 'test/runtime/proxy-keychain.test.ts', 'test/features/background/background-task-hang.test.ts', 'test/runtime/updater-preempt.test.ts', 'test/runtime/agy-bin-self-heal.test.ts']],
  ['src/runtime/net/', ['test/runtime/account-env.test.ts']],
  ['src/transport/http/', ['test/transport/http-contract-*.test.ts', 'test/transport/route-guard.test.ts', 'test/transport/media-route.test.ts']],
  ['src/host/commands/', ['test/integration/commands.test.ts', 'test/host/commands-gemini-and-extras.test.ts', 'test/features/translation/tsl-command.test.ts', 'test/features/image/slash-bridge-and-image-tool.test.ts', 'test/features/ecosystem/ecosystem.test.ts']],
  ['src/client/images/', ['test/client/client-dom.test.ts', 'test/transport/media-route.test.ts']],
  ['src/client/toolview/', ['test/client/toolview.test.ts', 'test/client/run-code-view.test.ts']],
  ['src/client/sections/', ['test/client/client-render.test.ts', 'test/client/catalog-rows.test.ts', 'test/client/orchestration-header.test.ts', 'test/client/subagent-panel.test.ts', 'test/client/session-badge.test.ts']],
  ['src/client/orchestration/', ['test/client/orchestration-header.test.ts', 'test/client/orchestration-seats.test.ts']],
  ['src/transport/http/routes/orchestration.ts', ['test/transport/http-contract-orchestration-toggle.test.ts', 'test/transport/http-contract-surface.test.ts']],
  ['src/transport/http/routes/tool-seats.ts', ['test/transport/http-contract-orchestration-toggle.test.ts', 'test/client/orchestration-seats.test.ts']],
  ['src/client/hooks/', ['test/client/client-api.test.ts', 'test/client/client-render.test.ts']],
  ['src/client/ui/', ['test/client/modal-overlay-isolation.test.ts', 'test/client/client-render.test.ts']],
]

function getGitChangedFiles() {
  const files = new Set()
  try {
    const staged = execSync('git diff --cached --name-only --diff-filter=ACMR', { cwd: ROOT, encoding: 'utf8' })
    for (const l of staged.split('\n')) if (l.trim()) files.add(l.trim())

    const unstaged = execSync('git diff --name-only --diff-filter=ACMR', { cwd: ROOT, encoding: 'utf8' })
    for (const l of unstaged.split('\n')) if (l.trim()) files.add(l.trim())

    const untracked = execSync('git ls-files --others --exclude-standard', { cwd: ROOT, encoding: 'utf8' })
    for (const l of untracked.split('\n')) if (l.trim()) files.add(l.trim())
  } catch (err) {
    console.error('Git status error:', err.message)
  }
  return Array.from(files)
}

// Tests live in domain subdirectories (test/<domain>/<name>.test.ts), mirroring
// the source layering. Walk the tree instead of reading one flat directory.
function listAllTests(dir = TEST_DIR, prefix = 'test') {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...listAllTests(join(dir, entry.name), rel))
    else if (entry.name.endsWith('.test.ts')) out.push(rel)
  }
  return out
}

/**
 * Expand mapping entries: they may name one file or a glob
 * (`test/provider/adapter-*.test.ts`), because a suite is allowed to be split
 * across several files in its domain directory.
 */
function expandTargets(entries, out) {
  for (const entry of entries) {
    if (!entry.includes('*')) {
      if (existsSync(join(ROOT, entry))) out.add(entry)
      continue
    }
    for (const hit of globSync(entry, { cwd: ROOT })) out.add(hit)
  }
}

/** Locate a test by bare basename anywhere under test/ (domain-agnostic). */
function findByBasename(allTests, name) {
  const base = basename(name)
  return allTests.find((t) => t.endsWith(`/${base}`)) ?? null
}

function resolveTargetTests(args) {
  const allTests = listAllTests()
  const targets = new Set()

  if (args.length > 0) {
    for (const arg of args) {
      if (arg === '--all') return allTests
      if (existsSync(join(ROOT, arg))) {
        targets.add(arg.startsWith('test/') ? arg : `test/${basename(arg)}`)
        continue
      }
      const query = arg.toLowerCase().replace(/\.test\.ts$/, '').replace(/^test\//, '')
      for (const m of allTests.filter((t) => t.toLowerCase().includes(query))) {
        targets.add(m)
      }
    }
    return Array.from(targets)
  }

  for (const file of getGitChangedFiles()) {
    if (file.startsWith('test/') && file.endsWith('.test.ts')) {
      targets.add(file)
      continue
    }
    if (COMPONENT_TEST_MAP[file]) expandTargets(COMPONENT_TEST_MAP[file], targets)
    for (const [prefix, mapped] of PREFIX_TEST_MAP) {
      if (file.startsWith(prefix)) expandTargets(mapped, targets)
    }
    if (file.startsWith('src/')) {
      const base = basename(file).replace(/\.tsx?$/, '')
      const guess = findByBasename(allTests, `${base}.test.ts`)
      if (guess !== null) targets.add(guess)
    }
  }

  return Array.from(targets)
}

const args = process.argv.slice(2)
const targets = resolveTargetTests(args)

if (targets.length === 0) {
  console.log('⚡ [Fast-Test] 工作区没有检测到任何代码变更。')
  console.log('💡 提示：可直接传参运行指定测试，例如：')
  console.log('   npm run test:fast models')
  console.log('   npm run test:fast warmup')
  console.log('   npm run test:fast --all')
  process.exit(0)
}

console.log(`⚡ [Fast-Test] 极速内环命中 ${targets.length} 个相关测试:`)
targets.forEach((t) => console.log(`   - ${t}`))
console.log('')

const start = Date.now()
const cacheDir = process.env.NODE_COMPILE_CACHE || join(tmpdir(), 'dsh-agy-link-node-compile-cache')
const res = spawnSync(
  process.execPath,
  ['--experimental-transform-types', '--test', ...targets],
  { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NODE_COMPILE_CACHE: cacheDir } },
)

const elapsed = ((Date.now() - start) / 1000).toFixed(2)
if (res.status === 0) {
  console.log(`\n✨ [Fast-Test] 全部通过！耗时: ${elapsed}s`)
} else {
  console.log(`\n❌ [Fast-Test] 存在失败用例。耗时: ${elapsed}s`)
}
process.exit(res.status ?? 1)
