// Issue #262 回归测试：未知自定义后台 purpose（如 dsh-timeline 的 timeline-report）
// 覆盖端到端调用、工作区与会话绑定隔离、系统提示条件转发以及续跑误判防护。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { AttemptInput } from '../../src/provider/attempt.ts'
import { collect, makeAdapter, msg, opts, toolResultMsg, workDir } from '../helpers/adapter-fixtures.ts'

test('issue #262: 未知自定义 purpose（timeline-report）走后台辅助通道且不抛 pinLowEffort 异常、不污染主会话绑定', async () => {
  const sessionDir = mkdtempSync(join(tmpdir(), 'agy-custom-purpose-ws-'))
  const argsFile = join(workDir, 'args-timeline-basic.json')
  const cwdFile = join(workDir, 'cwd-timeline-basic.txt')
  rmSync(argsFile, { force: true })
  rmSync(cwdFile, { force: true })
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  process.env.FAKE_AGY_CWD_FILE = cwdFile

  let capturedAttempt: AttemptInput | undefined
  try {
    const { adapter, store } = makeAdapter(
      { permissionMode: 'skip', workspaceRoot: '', auxNeutralWorkspace: true, transport: 'acp' },
      {
        sessionCwd: () => sessionDir,
        // 返回 null 回退到 CLI fake-agy，同时捕获传入 runAgyAttempt 的真实 AttemptInput
        runAcp: async (_deps, input) => {
          capturedAttempt = input
          return null
        },
      },
    )
    // 预置主会话已有绑定（验证自定义后台调用不会篡改 watermark 或覆盖 conversationId）
    store.set('sess-timeline', {
      conversationId: 'conv-main-99',
      lastMessageCount: 12,
      updatedAt: 1_700_000_000_000,
      model: 'gemini-3.8-flash',
    })

    const chunks = await collect(
      adapter.stream(
        opts([msg('user', '请汇总当前时间线进度')], {
          sessionId: 'sess-timeline' as never,
          purpose: 'timeline-report' as GenerateOptions['purpose'],
          reasoningEffort: 'high' as never,
        }),
      ),
    )

    const finish = chunks[chunks.length - 1] as { type: string; reason: { kind: string } }
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'stop')

    // 校验传入执行层的 AttemptInput 标志位
    assert.ok(capturedAttempt !== undefined, '应当进入 runAgyAttempt')
    assert.equal(capturedAttempt.isAux, true)
    assert.equal(capturedAttempt.isBackgroundAux, true)
    assert.equal(capturedAttempt.persistBinding, false)
    assert.equal(capturedAttempt.permissionMode, 'plan', '自定义后台辅助调用必须强制只读 plan 模式')
    assert.equal(capturedAttempt.effort, 'low', 'pinLowEffort 应将后台辅助调用档位固定为 low')
    assert.deepEqual(capturedAttempt.addDirs, [], '中立辅助工作区不得挂载主项目 --add-dir')

    // 校验实际进程参数与工作目录
    const spawnedCwd = readFileSync(cwdFile, 'utf8').replaceAll('\\', '/')
    assert.ok(spawnedCwd.endsWith('/agy-link/aux-cwd'), `期望运行在 aux-cwd，实际为 ${spawnedCwd}`)
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    assert.equal(argv[argv.indexOf('--mode') + 1], 'plan')
    assert.equal(argv[argv.indexOf('--effort') + 1], 'low')
    assert.equal(argv.includes('--conversation'), false, '一次性后台汇总不得复用主会话 conversationId')
    assert.equal(argv.includes('--add-dir'), false, '不得向 agy 暴露项目目录前缀')

    // 主会话绑定必须完好无损（既未改写 conversationId，也未缩小 lastMessageCount）
    const preserved = store.get('sess-timeline')
    assert.equal(preserved?.conversationId, 'conv-main-99')
    assert.equal(preserved?.lastMessageCount, 12)
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
    delete process.env.FAKE_AGY_CWD_FILE
    rmSync(sessionDir, { recursive: true, force: true })
  }
})

test('issue #262: isCustomAux 仅在显式传入非空 options.system 时转发系统提示，未传或为空时不泄露主会话系统提示', async () => {
  const argsFile = join(workDir, 'args-timeline-sys.json')
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  try {
    // 1. Level 0 形态：options.system 未传（undefined），即使 forwardSystemPrompt=true 且 messages 含 system 工具提示与主会话绑定
    const { adapter: adapterL0, store: storeL0 } = makeAdapter({
      forwardSystemPrompt: true,
      cloakSystemPrompt: false,
    })
    storeL0.set('sess-l0', {
      conversationId: 'conv-l0-main',
      lastMessageCount: 3,
      updatedAt: Date.now(),
      model: 'gemini-3.8-flash',
    })

    await collect(
      adapterL0.stream(
        opts(
          [
            msg('system', 'SECRET_HOST_TOOLS_PROMPT: invoke bash and edit_file'),
            msg('user', '第一轮用户问题'),
            msg('assistant', '第一轮助手回答'),
            msg('user', '生成 Level 0 时间线节点报告，禁止调用任何工具'),
          ],
          {
            sessionId: 'sess-l0' as never,
            purpose: 'timeline-report' as GenerateOptions['purpose'],
          },
        ),
      ),
    )
    const argvL0 = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    const promptL0 = argvL0[argvL0.indexOf('-p') + 1] ?? ''
    assert.ok(!promptL0.includes('SECRET_HOST_TOOLS_PROMPT'), '不得将 messages 中的主会话系统提示泄露给 Level 0 报告')
    assert.ok(!promptL0.includes('System instructions:'), '未传 options.system 时不应生成 System instructions 头')
    assert.ok(promptL0.includes('生成 Level 0 时间线节点报告'), '应保留当前汇总指令')
    assert.ok(promptL0.includes('第一轮用户问题') && promptL0.includes('第一轮助手回答'), '即使传入主会话 sessionId，新后台对话也应携带历史摘要')
    assert.equal(storeL0.get('sess-l0')?.lastMessageCount, 3, '主会话水位线不得被改动')

    // 2. options.system 为空字符串或纯空白时同样不转发
    for (const emptySys of ['', '   '] as const) {
      await collect(
        adapterL0.stream(
          opts(
            [
              msg('system', 'SECRET_HOST_TOOLS_PROMPT'),
              msg('user', '空 system 测试'),
            ],
            {
              purpose: 'timeline-report' as GenerateOptions['purpose'],
              system: emptySys,
            },
          ),
        ),
      )
      const argvEmpty = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
      const promptEmpty = argvEmpty[argvEmpty.indexOf('-p') + 1] ?? ''
      assert.ok(!promptEmpty.includes('SECRET_HOST_TOOLS_PROMPT'))
      assert.ok(!promptEmpty.includes('System instructions:'))
      assert.equal(promptEmpty, '空 system 测试')
    }

    // 3. Level >= 1 形态：显式传入非空 options.system（携带输出 JSON Schema），即使 forwardSystemPrompt=false 也必须转发
    const { adapter: adapterL1 } = makeAdapter({
      forwardSystemPrompt: false,
      cloakSystemPrompt: false,
    })
    const schemaSystem = 'OUTPUT_SCHEMA: Return strictly valid JSON {"headline": string, "items": Array<string>}'
    const runtimeSnapshot: Message = {
      role: 'user',
      content: [{ type: 'text', text: 'RUNTIME_SNAPSHOT_NOISE' }],
      source: { kind: 'runtime-context' },
    } as unknown as Message

    await collect(
      adapterL1.stream(
        opts([runtimeSnapshot, msg('user', '请合并以下 5 个 Level 0 分段报告')], {
          sessionId: 'sess-l1' as never,
          purpose: 'timeline-report' as GenerateOptions['purpose'],
          system: schemaSystem,
        }),
      ),
    )
    const argvL1 = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    const promptL1 = argvL1[argvL1.indexOf('-p') + 1] ?? ''
    assert.ok(promptL1.startsWith('System instructions:\n' + schemaSystem), '显式非空 options.system 必须置于头部转发')
    assert.ok(promptL1.includes('请合并以下 5 个 Level 0 分段报告'))
    assert.ok(!promptL1.includes('RUNTIME_SNAPSHOT_NOISE'), '自定义辅助调用不应混入主会话快照')
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
  }
})

test('issue #262: 自定义后台 purpose 携带主会话 goal/plan/ask/mirror 历史前缀时不触发续跑短路或串流', async () => {
  process.env.FAKE_AGY_MODE = 'ok'

  // 1. 历史末尾含 <goal_complete> / agytc-bridge-goal 工具结果
  const goalArgsFile = join(workDir, 'args-timeline-goal-guard.json')
  rmSync(goalArgsFile, { force: true })
  process.env.FAKE_AGY_ARGS_FILE = goalArgsFile
  try {
    const { adapter } = makeAdapter()
    const goalMessages: Message[] = [
      msg('user', '完成重构任务'),
      toolResultMsg({ callId: 'agytc-bridge-goal-g1-1', nestedText: '{"ok":true}', sourceKind: 'tool-goal' }),
      msg('user', '<goal_complete>\nGoal completed.\n</goal_complete>'),
    ]
    // 对照组：普通 chat 调用遇到 <goal_complete> 应直接短路且不启动 agy
    const chatChunks = await collect(adapter.stream(opts(goalMessages)))
    assert.deepEqual(chatChunks, [{ type: 'finish', reason: { kind: 'stop' } }])
    assert.equal(existsSync(goalArgsFile), false, '普通 chat 续跑跳应当短路')

    // 实验组：timeline-report 携带同样消息时必须正常启动 agy，不得空转短路
    const auxChunks = await collect(
      adapter.stream(opts(goalMessages, { purpose: 'timeline-report' as GenerateOptions['purpose'] })),
    )
    assert.equal((auxChunks[auxChunks.length - 1] as { reason: { kind: string } }).reason.kind, 'stop')
    assert.equal(existsSync(goalArgsFile), true, 'timeline-report 绝不能被 isGoalToolContinuation 短路')
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
  }

  // 2. 历史末尾含 dismissed plan 与 pending ask 工具结果
  const planAskArgsFile = join(workDir, 'args-timeline-plan-ask-guard.json')
  try {
    const { adapter } = makeAdapter()
    const dismissedPlan: Message[] = [
      msg('user', '规划方案'),
      toolResultMsg({ callId: 'agytc-bridge-plan-99', nestedText: 'Plan review was dismissed by the user.' }),
    ]
    rmSync(planAskArgsFile, { force: true })
    process.env.FAKE_AGY_ARGS_FILE = planAskArgsFile
    await collect(adapter.stream(opts(dismissedPlan, { purpose: 'timeline-report' as GenerateOptions['purpose'] })))
    assert.equal(existsSync(planAskArgsFile), true, 'timeline-report 绝不能被 dismissed plan 短路')

    const pendingAsk: Message[] = [
      msg('user', '询问偏好'),
      toolResultMsg({ callId: 'agytc-bridge-ask-88', nestedText: '{"pending":true,"message":"waiting"}' }),
    ]
    rmSync(planAskArgsFile, { force: true })
    await collect(adapter.stream(opts(pendingAsk, { purpose: 'timeline-report' as GenerateOptions['purpose'] })))
    assert.equal(existsSync(planAskArgsFile), true, 'timeline-report 绝不能被 pending ask 短路')
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
  }

  // 3. 历史末尾含活跃主会话镜像工具结果（detectContinuation 防串流）
  const mirrorArgsFile = join(workDir, 'args-timeline-mirror-guard.json')
  rmSync(mirrorArgsFile, { force: true })
  process.env.FAKE_AGY_ARGS_FILE = mirrorArgsFile
  try {
    const { adapter, runs } = makeAdapter()
    const liveRec = runs.create()
    liveRec.append({ kind: 'step', stepKey: 's0', stepKind: 'tool', text: 'run_command', raw: {} })
    liveRec.append({ kind: 'result', conversationId: 'conv-live', ok: true, response: 'MAIN_SESSION_LEAKED_STREAM', usage: {}, raw: {} })
    liveRec.settle(null)

    const mirrorTrail: Message[] = [
      msg('user', '执行命令'),
      toolResultMsg({ callId: `agytc-${liveRec.runId}-0`, nestedText: 'exit 0' }),
    ]
    // 实验组：timeline-report 携带主会话镜像工具结果时不复用录制流，而是独立启动后台进程
    const chunks = await collect(
      adapter.stream(opts(mirrorTrail, { purpose: 'timeline-report' as GenerateOptions['purpose'] })),
    )
    const streamedText = chunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => (c as { text: string }).text)
      .join('')
    assert.ok(!streamedText.includes('MAIN_SESSION_LEAKED_STREAM'), '不得串流复用主会话的 RunRecording')
    assert.equal(existsSync(mirrorArgsFile), true, '应当启动独立的后台 agy 进程')

    // 对照组：普通 chat 携带同一镜像工具结果时正常回放 RunRecording 且不额外启动进程
    rmSync(mirrorArgsFile, { force: true })
    const chatMirrorChunks = await collect(adapter.stream(opts(mirrorTrail)))
    const chatMirrorText = chatMirrorChunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => (c as { text: string }).text)
      .join('')
    assert.ok(chatMirrorText.includes('MAIN_SESSION_LEAKED_STREAM'), '普通 chat 续跑保持原样回放')
    assert.equal(existsSync(mirrorArgsFile), false, '普通 chat 续跑无需新开进程')
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
  }
})

test('issue #262: 原有 5 种已知 purpose 与 isReview 的系统提示转发、后台标志及绑定行为 100% 保持不变', async () => {
  const argsFile = join(workDir, 'args-known-purpose-invariants.json')
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  const captured: Array<{ label: string; input: AttemptInput; prompt: string }> = []
  try {
    const runOne = async (label: string, extra: Partial<GenerateOptions>, forwardSystemPrompt = false) => {
      let lastInput: AttemptInput | undefined
      const { adapter } = makeAdapter(
        { forwardSystemPrompt, cloakSystemPrompt: false, permissionMode: 'accept-edits', transport: 'acp' },
        {
          runAcp: async (_deps, input) => {
            lastInput = input
            return null
          },
        },
      )
      await collect(adapter.stream(opts([msg('user', '测试输入')], extra)))
      const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
      const prompt = argv[argv.indexOf('-p') + 1] ?? ''
      assert.ok(lastInput !== undefined, label)
      captured.push({ label, input: lastInput, prompt })
    }

    // 1. chat（forwardSystemPrompt=false 时不转发 system，persistBinding=true，isBackgroundAux=false）
    await runOne('chat', { system: 'CHAT_SYS_IGNORED' }, false)
    // 2. compaction（即使传了 system 也不得被 isCustomAux 误放行，isBackgroundAux=true）
    await runOne('compaction', { purpose: 'compaction', system: 'COMPACTION_SYS_IGNORED' }, false)
    // 3. session-title（始终转发 system，保留配置 permissionMode，isBackgroundAux=true）
    await runOne('session-title', { purpose: 'session-title', system: 'TITLE_SYS_KEPT' }, false)
    // 4. translation（单次翻译不转发 system，isBackgroundAux=false，保持调用方 effort）
    await runOne('translation', { purpose: 'translation' as never, system: 'TSL_SYS_IGNORED', reasoningEffort: 'high' as never }, false)
    // 5. image（原样使用 agyImagePrompt，isBackgroundAux=false）
    await runOne('image', { purpose: 'image' as never, agyImagePrompt: 'RAW_IMAGE_PROMPT', system: 'IMG_SYS_IGNORED' } as Partial<GenerateOptions>, false)
    // 6. isReview（REVIEW_POLICY 始终转发 system，isBackgroundAux=true）
    await runOne('review', { system: 'REVIEW_POLICY: return JSON' }, false)

    const byLabel = new Map(captured.map((x) => [x.label, x]))

    const chat = byLabel.get('chat')!
    assert.equal(chat.input.isAux, false)
    assert.equal(chat.input.isBackgroundAux, false)
    assert.equal(chat.input.persistBinding, true)
    assert.ok(!chat.prompt.includes('CHAT_SYS_IGNORED'))

    const compaction = byLabel.get('compaction')!
    assert.equal(compaction.input.isAux, true)
    assert.equal(compaction.input.isBackgroundAux, true)
    assert.equal(compaction.input.persistBinding, false)
    assert.equal(compaction.input.effort, 'low')
    assert.ok(!compaction.prompt.includes('COMPACTION_SYS_IGNORED'))

    const title = byLabel.get('session-title')!
    assert.equal(title.input.isAux, true)
    assert.equal(title.input.isBackgroundAux, true)
    assert.equal(title.input.permissionMode, 'accept-edits')
    assert.ok(title.prompt.includes('System instructions:\nTITLE_SYS_KEPT'))

    const tsl = byLabel.get('translation')!
    assert.equal(tsl.input.isAux, true)
    assert.equal(tsl.input.isBackgroundAux, false)
    assert.equal(tsl.input.effort, 'high')
    assert.ok(!tsl.prompt.includes('TSL_SYS_IGNORED'))

    const img = byLabel.get('image')!
    assert.equal(img.input.isAux, true)
    assert.equal(img.input.isBackgroundAux, false)
    assert.equal(img.prompt, 'RAW_IMAGE_PROMPT')

    const review = byLabel.get('review')!
    assert.equal(review.input.isAux, true)
    assert.equal(review.input.isBackgroundAux, true)
    assert.equal(review.input.persistBinding, false)
    assert.ok(review.prompt.includes('System instructions:\nREVIEW_POLICY: return JSON'))
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
  }
})
