import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import { BackgroundWakeWatcher } from '../../../src/features/background/watcher.ts'
import { RunRecording } from '../../../src/host/recording.ts'

function fakeAcp() {
  const listeners = new Map<string, Set<(u: Record<string, unknown>) => void>>()
  return {
    subscribed: 0,
    subscribeSession(sid: string, fn: (u: Record<string, unknown>) => void) {
      let set = listeners.get(sid)
      if (!set) { set = new Set(); listeners.set(sid, set) }
      set.add(fn)
      this.subscribed += 1
      return () => { set?.delete(fn) }
    },
    push(sid: string, update: Record<string, unknown>) {
      for (const fn of [...(listeners.get(sid) ?? [])]) fn(update)
    },
  }
}

function scheduleRecording(prompt: string, runCommandState = 'DONE') {
  const rec = new RunRecording('rec-467')
  rec.append({
    kind: 'step',
    stepKey: 'tc-cmd',
    stepKind: 'tool',
    state: runCommandState,
    text: '',
    tool: { name: 'run_command', args: { CommandLine: 'echo preparing' }, output: 'prepared' },
  })
  rec.append({
    kind: 'step',
    stepKey: 'tc-sched',
    stepKind: 'tool',
    state: 'DONE',
    text: '[scheduled] timer',
    // Deliberately omit TimerCondition -> defaults to 'never'.
    tool: { name: 'schedule', args: { DurationSeconds: 60, Prompt: prompt } },
  })
  rec.append({ kind: 'result', ok: true, response: 'Waiting for timer.', conversationId: 'conv-467', usage: {}, raw: null })
  rec.settle(null)
  return rec
}

async function drainMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

test('issue #467: non-released ACP schedule with default TimerCondition never double-wakes after native agy timer wave reports', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const proc = fakeAcp()
  const followups: string[] = []
  const presented: string[] = []
  const sid = 'sid-467'

  const watcher = new BackgroundWakeWatcher({
    getConfig: () => ({ ...defaultConfig(), backgroundWakeup: true }),
    coalesceMs: 20,
    acpReportSilenceMs: 50,
    acpReportUsageGraceMs: 20,
    acpToolGraceMs: 60,
    presentAcpReport: async (_sessionKey, text) => { presented.push(text); return presented.length },
    resolveAgent: async () => ({
      status: 'idle',
      inbox: { nextTurn: [] },
      followup: (m) => followups.push(String((m.content[0] as { text?: string })?.text)),
    }),
  })
  t.after(() => watcher.dispose())

  watcher.onAttemptStart('sess-467')
  watcher.onAttemptSettled({
    sessionKey: 'sess-467',
    conversationId: 'conv-467',
    transport: 'acp',
    recording: scheduleRecording('check deployment'),
    failure: null,
    superseded: false,
    acpProcess: proc as never,
    acpSessionId: sid,
    scheduleReleased: false,
  })
  assert.equal(proc.subscribed, 1, 'non-released ACP schedule keeps acpWatch attached')
  assert.equal(watcher.status().pendingTimers, 1)

  // Native agy timer fires at T+60s and begins an autonomous wave that runs >2s of tools (until ~T+110s).
  t.mock.timers.tick(60_000)
  proc.push(sid, { sessionUpdate: 'tool_call', toolCallId: 'tc-native-1', title: 'run_command', status: 'in_progress' })
  await drainMicrotasks()

  // T+62.5s: local fallback timer (60s + 2s = 62s) is now in the past, but native wave is mid-flight.
  t.mock.timers.tick(2_500)
  await drainMicrotasks()
  assert.equal(followups.length, 0, 'local fallback must not fire mid-wave while native ACP is working')

  // T+110s: native wave finishes its checks and streams its final report + usage_update.
  t.mock.timers.tick(47_500)
  proc.push(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-native-1', title: 'run_command', status: 'completed' })
  proc.push(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Deployment finished cleanly after the timer.' } })
  proc.push(sid, { sessionUpdate: 'usage_update', contextUsed: 5000 })
  await drainMicrotasks()
  t.mock.timers.tick(200)
  await drainMicrotasks()
  t.mock.timers.tick(200)
  await drainMicrotasks()

  assert.deepEqual(presented, ['Deployment finished cleanly after the timer.'], 'native report presented directly once')
  assert.equal(followups.length, 0, 'no duplicate [Background Task Wakeup] after native report completed')
  assert.equal(watcher.status().pendingTimers, 0, 'native fallback timer was cleared after native report')
})

test('issue #467: fallback still wakes when native ACP timer never fires, and future timers survive unrelated early reports', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const proc = fakeAcp()
  const followups: string[] = []
  const presented: string[] = []
  const sid = 'sid-467-fallback'

  const watcher = new BackgroundWakeWatcher({
    getConfig: () => ({ ...defaultConfig(), backgroundWakeup: true }),
    coalesceMs: 20,
    acpReportSilenceMs: 50,
    acpToolGraceMs: 60,
    presentAcpReport: async (_sessionKey, text) => { presented.push(text); return presented.length },
    resolveAgent: async () => ({
      status: 'idle',
      inbox: { nextTurn: [] },
      followup: (m) => followups.push(String((m.content[0] as { text?: string })?.text)),
    }),
  })
  t.after(() => watcher.dispose())

  // Schedule B is 60s out.
  watcher.onAttemptSettled({
    sessionKey: 'sess-467-fallback',
    conversationId: 'conv-467',
    transport: 'acp',
    recording: scheduleRecording('fallback check B'),
    failure: null,
    superseded: false,
    acpProcess: proc as never,
    acpSessionId: sid,
    scheduleReleased: false,
  })
  assert.equal(watcher.status().pendingTimers, 1)

  // An unrelated early ACP report at T+5s must NOT cancel a schedule due at T+62s.
  t.mock.timers.tick(5_000)
  proc.push(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Unrelated progress note.' } })
  await drainMicrotasks()
  t.mock.timers.tick(100)
  await drainMicrotasks()
  assert.deepEqual(presented, ['Unrelated progress note.'])
  assert.equal(watcher.status().pendingTimers, 1, 'future schedule due at T+62s is not cancelled by an unrelated report at T+5s')

  // Native timer never fires and ACP stays completely silent -> local fallback must still fire after T+62s.
  t.mock.timers.tick(60_000)
  await drainMicrotasks()
  t.mock.timers.tick(200)
  await drainMicrotasks()
  assert.equal(followups.length, 1, 'silent native timer still falls back to DSH wakeup')
  assert.ok(followups[0]!.includes('fallback check B'))
})
