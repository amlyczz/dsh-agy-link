// In-process mirror of test/fake-agy.mjs. Intercepts ONLY opts.bin === FAKE_AGY
// via __setAgyProcessSpawnerForTest so adapter and failover suites keep full
// protocol fidelity without paying a Node process boot per turn.
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  __setAgyProcessSpawnerForTest,
  isBackgroundStderrNoise,
  type RunOptions,
  type RunOutcome,
  type RunningProcess,
} from '../../src/runtime/agy/process.ts'
import { FAKE_AGY } from './paths.ts'

const REAL_MODES = new Set([
  'real', 'real-error', 'real-denied', 'real-fail',
  'real-quota', 'real-quota-partial', 'real-bare', 'quota-once',
])

function recordInvocation(env: NodeJS.ProcessEnv, argv: readonly string[], cwd: string | undefined, stdinPayload: string | undefined): number {
  let invocation = 0
  if (env.FAKE_AGY_INVOCATION_FILE) {
    try {
      const f = env.FAKE_AGY_INVOCATION_FILE
      const prev = existsSync(f) ? readFileSync(f, 'utf8') : ''
      invocation = prev.split('\n').filter(Boolean).length
      writeFileSync(f, prev + 'x\n')
    } catch { /* counting is best-effort */ }
  }
  if (env.FAKE_AGY_ARGS_FILE) {
    try { writeFileSync(env.FAKE_AGY_ARGS_FILE, JSON.stringify(argv)) } catch { /* best-effort */ }
  }
  if (env.FAKE_AGY_ENV_FILE) {
    try {
      writeFileSync(env.FAKE_AGY_ENV_FILE, JSON.stringify({
        HTTP_PROXY: env.HTTP_PROXY,
        HTTPS_PROXY: env.HTTPS_PROXY,
        ALL_PROXY: env.ALL_PROXY,
        http_proxy: env.http_proxy,
        https_proxy: env.https_proxy,
      }))
    } catch { /* best-effort */ }
  }
  if (env.FAKE_AGY_CWD_FILE) {
    try { writeFileSync(env.FAKE_AGY_CWD_FILE, cwd ? realpathSync(cwd) : process.cwd()) } catch { /* best-effort */ }
  }
  if (env.FAKE_AGY_STDIN_FILE) {
    try { writeFileSync(env.FAKE_AGY_STDIN_FILE, stdinPayload ?? '') } catch { /* best-effort */ }
  }
  return invocation
}

function runFakeInProc(opts: RunOptions): RunningProcess | null {
  if (opts.bin !== FAKE_AGY) return null
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) }
  const argv = [...opts.args]
  const mode = env.FAKE_AGY_MODE ?? 'ok'
  const conv = argv.includes('--conversation') ? (argv[argv.indexOf('--conversation') + 1] ?? 'conv-fresh-1') : 'conv-fresh-1'
  const started = Date.now()

  let stdout = ''
  let stderr = ''
  let timedOut = false
  let aborted = false
  let capped = false
  let settled = false
  let idleBudgetMs = opts.timeoutMs
  let watchdog: NodeJS.Timeout | null = null
  let turnCap: NodeJS.Timeout | null = null
  let hangTimer: NodeJS.Timeout | null = null
  let startTimer: NodeJS.Immediate | null = null
  let activeSleepCancel: (() => void) | null = null
  let resolveOutcome!: (out: RunOutcome) => void

  const outcome = new Promise<RunOutcome>((resolve) => { resolveOutcome = resolve })

  const clearAll = (): void => {
    if (startTimer !== null) { clearImmediate(startTimer); startTimer = null }
    if (watchdog !== null) { clearTimeout(watchdog); watchdog = null }
    if (turnCap !== null) { clearTimeout(turnCap); turnCap = null }
    if (hangTimer !== null) { clearInterval(hangTimer); hangTimer = null }
    if (activeSleepCancel !== null) { const fn = activeSleepCancel; activeSleepCancel = null; fn() }
  }

  const finish = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    if (settled) return
    settled = true
    clearAll()
    opts.signal?.removeEventListener('abort', onAbort)
    resolveOutcome({
      code,
      signal,
      timedOut,
      aborted,
      capped,
      idleGraceTerminated: false,
      stdout,
      stderrTail: stderr,
      durationMs: Date.now() - started,
    })
  }

  const refreshWatchdog = (): void => {
    if (!idleBudgetMs || idleBudgetMs <= 0 || settled) return
    if (watchdog !== null) clearTimeout(watchdog)
    watchdog = setTimeout(() => {
      timedOut = true
      finish(143, 'SIGTERM')
    }, idleBudgetMs)
  }

  const onAbort = (): void => {
    aborted = true
    finish(143, 'SIGTERM')
  }

  const writeStdout = (chunk: string): void => {
    if (settled) return
    refreshWatchdog()
    stdout += chunk
    if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000)
    for (const part of chunk.split('\n')) {
      if (part !== '') opts.onLine?.(part.replace(/\r$/, ''))
    }
  }
  const emit = (obj: unknown): void => writeStdout(JSON.stringify(obj) + '\n')
  const writeStderr = (chunk: string): void => {
    if (settled) return
    stderr = (stderr + chunk).slice(-4096)
    if (opts.stderrKeepalive && chunk.split('\n').some((l) => l !== '' && !isBackgroundStderrNoise(l))) {
      refreshWatchdog()
    }
  }

  const sleep = (ms: number): Promise<boolean> => {
    if (settled) return Promise.resolve(false)
    if (!(ms > 0)) return Promise.resolve(true)
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        activeSleepCancel = null
        resolve(!settled)
      }, ms)
      activeSleepCancel = () => {
        clearTimeout(t)
        resolve(false)
      }
    })
  }

  const emitRealMode = (invocation: number): void => {
    const lines: string[] = []
    const push = (obj: unknown) => lines.push(JSON.stringify(obj) + '\n')
    push({ event: 'init', conversation_id: conv, init: { model: 'gemini-3-7-flash', cwd: '/tmp', tools: ['run_command', 'read_file'] } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'DONE', step_type: 'user_input' } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'DONE', step_type: 'checkpoint', duration_seconds: 0.1 } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'DONE', step_type: 'agent_response', duration_seconds: 1.2, usage: { input_tokens: 500, output_tokens: 40, thinking_tokens: 80, total_tokens: 540 } } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } } } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 3, state: 'DONE', step_type: 'tool', duration_seconds: 0.3, tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: 'note1.txt\nnote2.txt\n' } } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'find_by_name', tool_info: { name: 'find_by_name', parameters: { Pattern: 'note*.txt' } } } })
    const toolError = mode === 'real-denied'
      ? 'Permission denied automatically in headless plan mode: read_file ~/.agents'
      : 'Find command timed out.'
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 4, state: 'ERROR', step_type: 'tool', duration_seconds: 30, tool_name: 'find_by_name', tool_info: { name: 'find_by_name', parameters: { Pattern: 'note*.txt' }, error: { type: 'TOOL_ERROR', message: toolError } } } })
    if (mode === 'real-denied') {
      push({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: '', duration_seconds: 5, num_turns: 1, usage: { input_tokens: 100, output_tokens: 0 } } })
      writeStdout(lines.join(''))
      return
    }
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'There are ' } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: '2 files, ' } })
    push({ event: 'step_update', step_update: { conversation_id: conv, step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: '6 words total.', duration_seconds: 2, usage: { input_tokens: 900, output_tokens: 60, thinking_tokens: 15, cache_read_tokens: 200, total_tokens: 960 } } })
    if (mode === 'real-quota') {
      push({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h54m14s.', duration_seconds: 5, num_turns: 1, usage: { input_tokens: 100, output_tokens: 0 } } })
    } else if (mode === 'real-quota-partial') {
      push({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: 'There are 2 files, 6 words total.', error: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h43m38s.', duration_seconds: 5, num_turns: 1, usage: { input_tokens: 100, output_tokens: 12 } } })
    } else if (mode === 'quota-once' && invocation === 0) {
      push({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h54m14s.', duration_seconds: 5, num_turns: 1, usage: { input_tokens: 100, output_tokens: 0 } } })
    } else if (mode === 'real-bare') {
      push({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: '', error: 'upstream request failed while generating (request id 8f3ac2)', duration_seconds: 5, num_turns: 1, usage: { input_tokens: 100, output_tokens: 0 } } })
    } else if (mode === 'real-fail') {
      push({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: '', error: 'model overloaded', duration_seconds: 5, num_turns: 1, usage: { input_tokens: 100, output_tokens: 0 } } })
    } else if (mode === 'real') {
      push({ event: 'result', result: { conversation_id: conv, status: 'DONE', response: 'There are 2 files, 6 words total.', duration_seconds: 5, num_turns: 1, usage: { input_tokens: 900, output_tokens: 100, thinking_tokens: 95, cache_read_tokens: 200, total_tokens: 1000 } } })
    } else if (mode === 'quota-once') {
      push({ event: 'result', result: { conversation_id: conv, status: 'DONE', response: 'answered after failover', duration_seconds: 2, num_turns: 1, usage: { input_tokens: 700, output_tokens: 40, total_tokens: 740 } } })
    } else {
      push({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: 'There are 2 files, 6 words total.', error: toolError, duration_seconds: 5, num_turns: 1, usage: { input_tokens: 900, output_tokens: 100, thinking_tokens: 95, cache_read_tokens: 200, total_tokens: 1000 } } })
    }
    writeStdout(lines.join(''))
  }

  const run = async (): Promise<void> => {
    if (settled) return
    const invocation = recordInvocation(env, argv, opts.cwd, opts.stdinPayload)

    if (argv[0] === '--version') {
      writeStdout('agy version 1.1.13-fake\n')
      return finish(0)
    }
    if (argv[0] === 'models') {
      if (env.FAKE_AGY_MODELS === 'text') {
        writeStdout('gemini-3-6-flash    Gemini 3.6 Flash\ngemini-3-6-flash-high    Gemini 3.6 Flash High\nclaude-sonnet-4-6    Claude Sonnet 4.6\n')
        return finish(0)
      }
      if (env.FAKE_AGY_MODELS === 'fail') {
        writeStderr('Error: Please sign in\n')
        return finish(1)
      }
      writeStdout(JSON.stringify([
        { id: 'gemini-3-6-flash', display_name: 'Gemini 3.6 Flash' },
        { id: 'gemini-3-6-flash-high', display_name: 'Gemini 3.6 Flash High' },
        { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
      ]))
      return finish(0)
    }

    if (mode === 'exit12') {
      writeStderr('boom: fake crash\n')
      return finish(12)
    }
    if (mode === 'hang') {
      let i = 0
      hangTimer = setInterval(() => {
        emit({ event: 'step_update', step_update: { step_type: 'tool', status: 'ACTIVE', step_id: 'task-' + i++, tool_name: 'run_command' } })
      }, 50)
      return
    }
    if (mode === 'location-denied') {
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.', duration_seconds: 0.4, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } })
      return finish(3)
    }
    if (mode === 'effort-unsupported') {
      const at = argv.indexOf('--effort')
      if (at >= 0) {
        const effort = argv[at + 1] ?? ''
        const modelAt = argv.indexOf('--model')
        const model = modelAt >= 0 ? (argv[modelAt + 1] ?? '') : ''
        emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection (--model "' + model + '" --effort "' + effort + '"): --effort is not supported for model "' + model + '"', duration_seconds: 0, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } })
        return finish(1)
      }
      emit({ event: 'init', conversation_id: conv, model: 'gemini-3.8-flash' })
      emit({ event: 'step_update', idx: 1, step_type: 'text', text: 'answered' })
      emit({ event: 'step_update', idx: 1, step_type: 'text', text: 'answered without --effort' })
      emit({ event: 'result', result: { conversation_id: conv, status: 'DONE', response: 'answered without --effort', duration_seconds: 1, num_turns: 1, usage: { input_tokens: 900, output_tokens: 40, total_tokens: 940 } } })
      return finish(0)
    }
    if (mode === 'model-unsupported') {
      const modelAt = argv.indexOf('--model')
      const model = modelAt >= 0 ? (argv[modelAt + 1] ?? '') : ''
      if (invocation === 0) {
        emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection (--model "' + model + '" --effort ""): model ' + model + ' is not recognized as a known model or custom model in settings', duration_seconds: 0, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } })
        return finish(1)
      }
      emit({ event: 'init', conversation_id: conv, model })
      emit({ event: 'step_update', idx: 1, step_type: 'text', text: 'answered on supported account' })
      emit({ event: 'result', result: { conversation_id: conv, status: 'DONE', response: 'answered on supported account', duration_seconds: 1, num_turns: 1, usage: { input_tokens: 900, output_tokens: 40, total_tokens: 940 } } })
      return finish(0)
    }
    if (mode === 'exit-eligible') {
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.', duration_seconds: 0.4, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } })
      return finish(1)
    }
    if (mode === 'exit-eligible-network') {
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'Eligibility check failed: failed to get profile picture: Get "https://lh3.googleusercontent.com/a/ACg8ocMec37sVbokmmQmoQfiAxrgAt_t2vTgleK30Fa8qMMWfA=s96-c": net/http: TLS handshake timeout', duration_seconds: 0.4, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } })
      return finish(1)
    }
    if (mode === 'exit-error') {
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'upstream request failed while generating (request id 8f3ac2)', duration_seconds: 8.2, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } })
      return finish(1)
    }

    if (!(await sleep(Number(env.FAKE_AGY_DELAY_MS ?? 0)))) return

    if (mode === 'auth') {
      writeStderr('Please sign in. Visit https://accounts.google.com/o/oauth2/auth?access_type=offline&code=4/AbCdEf123 to authenticate, then paste the authorization code.\n')
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', error: 'authentication failed or timed out' } })
      return finish(0)
    }
    if (mode === 'auth-network') {
      writeStderr('Print mode: token validation failed due to network error (token may still be valid): Post "https://oauth2.googleapis.com/token": EOF\n')
      writeStdout('Print mode: silent auth failed\nPlease sign in\n')
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', error: 'You are not logged into Antigravity.' } })
      return finish(1)
    }
    if (mode === 'auth-jitter') {
      const home = env.HOME || env.USERPROFILE
      if (home) {
        try {
          const logDir = join(home, '.gemini', 'antigravity-cli', 'log')
          mkdirSync(logDir, { recursive: true })
          writeFileSync(join(logDir, `cli-${Date.now()}.log`), [
            'I1016 17:29:16.281503       1 printmode.go:403] Print mode: not authenticated, trying silent auth',
            'I1016 17:29:16.708947     291 keyring.go:64] keyringAuth: loaded token, expiry=2026-10-16 09:38:48.745 +0000 UTC expired=false',
            'W1016 17:29:26.284604       1 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth',
            'I1016 17:29:26.284725       1 printmode.go:409] Print mode: silent auth failed',
          ].join('\n'))
        } catch { /* evidence is best-effort in a fake */ }
      }
      writeStderr('Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?access_type=offline\nError: authentication timed out.\n')
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', error: 'You are not logged into Antigravity.' } })
      return finish(1)
    }
    if (mode === 'slow-init') {
      emit({ event: 'init', conversation_id: conv, model: 'gemini-3-6-flash' })
      emit({ event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'working' } })
      if (!(await sleep(Number(env.FAKE_AGY_DELAY_MS ?? 200)))) return
      emit({ event: 'result', result: { conversation_id: conv, status: 'DONE', response: 'late answer', duration_seconds: 2, num_turns: 1, usage: { input_tokens: 10, output_tokens: 2 } } })
      return finish(0)
    }
    if (mode === 'subagent-quota-live') {
      const cid = conv || 'conv-sub-live-' + invocation
      const home = env.FAKE_AGY_BRAIN_HOME || env.HOME || env.USERPROFILE || ''
      emit({ event: 'init', conversation_id: cid, model: 'gemini-3-7-flash' })
      emit({ event: 'step_update', idx: 1, step_type: 'thinking', text: 'Delegating to subagent...' })
      if (home !== '' && invocation === 0) {
        const subId = 'sub-live-' + invocation
        const mainSubDir = join(home, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'subagents')
        const subLogDir = join(home, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs')
        mkdirSync(mainSubDir, { recursive: true })
        mkdirSync(subLogDir, { recursive: true })
        writeFileSync(join(mainSubDir, `${subId}.json`), JSON.stringify({ conversationId: subId, subagentDescriptor: { typeName: 'image-generator', role: 'Sprite Illustrator' }, state: 'SUBAGENT_STATE_ALIVE' }))
        writeFileSync(join(subLogDir, 'transcript.jsonl'), JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'ERROR',
          content: 'Encountered error in step execution: image failed to generate: failed to generate content: 429 Too Many Requests, body: {"error":{"code":429,"message":"You have exhausted your capacity on this model. Your quota will reset after 4h58m46s.","status":"RESOURCE_EXHAUSTED","details":[{"reason":"QUOTA_EXHAUSTED","metadata":{"model":"gemini-3.1-flash-image","quotaResetDelay":"4h58m46.43s"}}]}}',
        }) + '\n')
        if (!(await sleep(Number(env.FAKE_AGY_SUBAGENT_WAIT_MS ?? 1800)))) return
        emit({ event: 'result', result: { conversation_id: cid, status: 'DONE', response: 'finished without failover', duration_seconds: 1.8, num_turns: 1, usage: { input_tokens: 50, output_tokens: 10 } } })
        return finish(0)
      }
      emit({ event: 'step_update', idx: 2, step_type: 'text', text: 'answered on healthy account' })
      emit({ event: 'result', result: { conversation_id: cid, status: 'DONE', response: 'answered on healthy account', duration_seconds: 0.2, num_turns: 1, usage: { input_tokens: 40, output_tokens: 10 } } })
      return finish(0)
    }
    if (mode === 'parent-429-loop') {
      const cid = conv || 'conv-parent-429-' + invocation
      const home = env.FAKE_AGY_BRAIN_HOME || env.HOME || env.USERPROFILE || ''
      const failAll = env.FAKE_AGY_FAIL_ALL === '1'
      const failModel = env.FAKE_AGY_FAIL_MODEL || ''
      const modelAt = argv.indexOf('--model')
      const reqModel = modelAt >= 0 ? (argv[modelAt + 1] ?? '') : ''
      const shouldFail = failAll || (failModel !== '' ? reqModel === failModel : invocation === 0)
      emit({ event: 'init', conversation_id: cid, model: reqModel || 'gemini-4-neon' })
      if (home !== '' && shouldFail) {
        const logDir = join(home, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs')
        mkdirSync(logDir, { recursive: true })
        const rows = [
          JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).' }),
          JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'API error (attempt 2): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).' }),
          JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'API error (attempt 3): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).' }),
        ]
        if (env.FAKE_AGY_STOP_HOOK === '1') {
          rows.push(JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: "Stop hook blocked termination: You are still working toward the user's goal." }))
        }
        writeFileSync(join(logDir, 'transcript_full.jsonl'), rows.join('\n') + '\n')
        if (!(await sleep(Number(env.FAKE_AGY_LOOP_WAIT_MS ?? 10_000)))) return
        emit({ event: 'result', result: { conversation_id: cid, status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).', usage: { input_tokens: 0, output_tokens: 0 } } })
        return finish(1)
      }
      emit({ event: 'step_update', idx: 2, step_type: 'text', text: 'Compacted summary ready.' })
      emit({ event: 'result', result: { conversation_id: cid, status: 'DONE', response: 'Compacted summary ready.', duration_seconds: 0.2, num_turns: 1, usage: { input_tokens: 80, output_tokens: 12 } } })
      return finish(0)
    }
    if (mode === 'tos-violation') {
      emit({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: 'This service has been disabled in this account for violation of Terms of Service (TOS_VIOLATION).', error: 'PERMISSION_DENIED (code 403): TOS_VIOLATION: This service has been disabled in this account.', duration_seconds: 0.1, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } })
      return finish(1)
    }

    if (REAL_MODES.has(mode)) {
      emitRealMode(invocation)
      return finish(0)
    }

    const lines: string[] = []
    const push = (obj: unknown) => lines.push(JSON.stringify(obj) + '\n')
    if (mode === 'noise') {
      lines.push('\u26a0 fetching model catalog\n')
      push({ event: 'init', conversation_id: conv, model: 'gemini-3-6-flash' })
      lines.push('some progress noise\n')
    } else {
      push({ event: 'init', conversation_id: conv, model: 'gemini-3-6-flash' })
    }
    push({ event: 'step_update', idx: 1, step_type: 'thinking', text: 'Thinking...' })
    push({ event: 'step_update', idx: 1, step_type: 'thinking', text: 'Thinking... carefully' })
    push({ event: 'step_update', idx: 2, step_type: 'tool', tool_info: { name: 'read_file', parameters: { path: '/tmp/x' } } })
    push({ event: 'step_update', idx: 2, step_type: 'tool', tool_info: { name: 'read_file', parameters: { path: '/tmp/x' }, output: 'file contents here' } })
    push({ event: 'step_update', idx: 3, step_type: 'text', text: 'Hello' })
    const reply = env.FAKE_AGY_REPLY ?? 'Hello from fake agy'
    push({ event: 'step_update', idx: 3, step_type: 'text', text: reply })
    push({ event: 'result', result: { conversation_id: conv, status: 'DONE', response: reply, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 3 } } })
    writeStdout(lines.join(''))
    return finish(0)
  }

  refreshWatchdog()
  if (opts.maxTurnMs !== undefined && opts.maxTurnMs > 0) {
    turnCap = setTimeout(() => {
      capped = true
      finish(143, 'SIGTERM')
    }, opts.maxTurnMs)
    turnCap.unref?.()
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  if (opts.signal?.aborted) {
    onAbort()
  } else {
    startTimer = setImmediate(() => {
      startTimer = null
      void run()
    })
  }

  return {
    child: { pid: undefined, kill: () => true, once: () => {}, on: () => {} } as unknown as ChildProcess,
    outcome,
    noteActivity: (budgetMs?: number) => {
      if (budgetMs !== undefined) idleBudgetMs = budgetMs
      refreshWatchdog()
    },
    exemptIdleGrace: () => {},
    kill: (reason) => {
      if (reason === 'timeout') timedOut = true
      else if (reason === 'abort') aborted = true
      finish(143, 'SIGTERM')
    },
  }
}

export function enableInProcFakeAgy(): void {
  __setAgyProcessSpawnerForTest(runFakeInProc)
}

export function disableInProcFakeAgy(): void {
  __setAgyProcessSpawnerForTest(null)
}
