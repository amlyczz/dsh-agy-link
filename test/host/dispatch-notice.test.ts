import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BlockAssembler, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { apply as installLlmInvariant } from '@deepseek-ai/dsh-llm/invariant'
import { STATUS_NOTICE_BLOCK_INDEX, StatusNoticeBlock, awaitWithNotices } from '../../src/host/adapter.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { SlotUnavailableError, WaitTimeoutError } from '../../src/host/credential-slot.ts'
import { dispatchCredentialSlot } from '../../src/provider/attempt-outcome.ts'
import { selectSessionAccountWithWait } from '../../src/provider/session-selection.ts'
import { defaultConfig } from '../../src/common/types.ts'
import type { AttemptDeps, AttemptInput } from '../../src/provider/attempt.ts'

async function runWithDshInvariant(chunks: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  let wrapper: ((options: unknown, next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>) | undefined
  await installLlmInvariant({
    invariants: {
      register: (_pkg: string, install: (ctx: unknown, fail: (msg: string) => never) => void) => {
        install(
          {
            on: (event: string, fn: (options: unknown, next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>) => {
              if (event === 'llm/stream') wrapper = fn
            },
          },
          (msg: string) => {
            throw new Error(msg)
          },
        )
        return () => {}
      },
    },
  } as never)
  assert.ok(wrapper, 'dsh-llm/invariant must register llm/stream hook')
  const out: StreamChunk[] = []
  for await (const ch of wrapper({}, () => chunks)) out.push(ch)
  return out
}

function assertNonNegativeChunkIndices(chunks: readonly StreamChunk[]): void {
  for (const ch of chunks) {
    if ('index' in ch) {
      assert.ok(Number.isSafeInteger(ch.index) && ch.index >= 0, `expected non-negative safe integer index, got ${String(ch.index)}`)
    }
  }
}

/** Collect every chunk an async generator yields plus its return value. */
async function drain<T>(gen: AsyncGenerator<{ type: string; index?: number; text?: string }, T, void>) {
  const chunks: Array<{ type: string; index?: number; text?: string }> = []
  for (;;) {
    const step = await gen.next()
    if (step.done === true) return { chunks, value: step.value }
    chunks.push(step.value)
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

test('awaitWithNotices stays silent when the wait is short', async () => {
  const { chunks, value } = await drain(
    awaitWithNotices(Promise.resolve('granted'), {
      intervalMs: 5_000,
      notice: () => 'should never appear',
    }),
  )
  assert.deepEqual(chunks, [], 'a fast dispatch must not pollute the transcript')
  assert.equal(value, 'granted')
})

test('awaitWithNotices reports the wait without losing the result', async () => {
  let release: (v: string) => void = () => {}
  const work = new Promise<string>((resolve) => {
    release = resolve
  })
  const gen = awaitWithNotices(work, {
    intervalMs: 15,
    escalate: 2,
    maxIntervalMs: 60,
    notice: (elapsedMs) => 'waiting ' + Math.max(1, Math.round(elapsedMs / 10)) + 'u',
  })
  const first = await gen.next()
  assert.equal(first.done, false)
  assert.deepEqual(first.value, { type: 'block-start', index: STATUS_NOTICE_BLOCK_INDEX, blockType: 'reasoning' })
  assert.equal(STATUS_NOTICE_BLOCK_INDEX, 0, 'notice index must be a non-negative safe integer')

  const second = await gen.next()
  assert.equal(second.done, false)
  const chunk = second.value as { type: string; index: number; text: string }
  assert.equal(chunk.type, 'reasoning-delta')
  assert.equal(chunk.index, STATUS_NOTICE_BLOCK_INDEX)
  assert.match(chunk.text, /^waiting \d+u\n$/)
  release('done')
  const rest = await drain(gen)
  assert.equal(rest.value, 'done', 'the awaited value survives the notices')
  const end = rest.chunks[rest.chunks.length - 1] as { type: string; index: number; block: { type: string; text: string } }
  assert.equal(end.type, 'block-end')
  assert.equal(end.index, STATUS_NOTICE_BLOCK_INDEX)
  assert.equal(end.block.type, 'reasoning')
  assert.match(end.block.text, /^waiting \d+u\n$/)
})

test('awaitWithNotices escalates the cadence so long waits stay quiet', async () => {
  const noticeTimes: number[] = []
  const started = Date.now()
  let release: (v: number) => void = () => {}
  const work = new Promise<number>((resolve) => {
    release = resolve
  })
  const gen = awaitWithNotices(work, {
    intervalMs: 10,
    escalate: 3,
    maxIntervalMs: 200,
    notice: () => {
      noticeTimes.push(Date.now() - started)
      return 'tick'
    },
  })
  for (;;) {
    const step = await gen.next()
    if (step.done === true) break
    if (noticeTimes.length >= 3) {
      release(7)
    }
  }
  assert.ok(noticeTimes.length >= 3, 'three notices expected, got ' + noticeTimes.length)
  const gap1 = noticeTimes[1]! - noticeTimes[0]!
  const gap2 = noticeTimes[2]! - noticeTimes[1]!
  assert.ok(gap2 > gap1, 'cadence must grow (gap1=' + gap1 + 'ms, gap2=' + gap2 + 'ms)')
})

test('awaitWithNotices forwards the rejection untouched', async () => {
  const boom = new Error('slot exploded')
  await assert.rejects(
    drain(
      awaitWithNotices(Promise.reject(boom), {
        intervalMs: 5_000,
        notice: () => 'never',
      }),
    ),
    (err: unknown) => err === boom,
    'the original error instance must reach the caller',
  )
})

test('awaitWithNotices ends cleanly when the caller abandons it', async () => {
  const work = new Promise<string>(() => {
    /* never settles */
  })
  const gen = awaitWithNotices(work, { intervalMs: 10, notice: () => 'still waiting' })
  const first = await gen.next()
  assert.equal(first.done, false)
  assert.equal(first.value.type, 'block-start')
  const second = await gen.next()
  assert.equal(second.done, false)
  assert.equal(second.value.type, 'reasoning-delta')
  // Simulate Stop: close the generator while the work is still pending. It is
  // suspended at the `yield`, so return() must resolve immediately and the
  // timer must be cleared by the finally block (no dangling handle keeps the
  // process alive).
  await gen.return('abandoned' as never)
  const after = await gen.next()
  assert.equal(after.done, true, 'a closed generator must not keep yielding')
})

test('issue #301: all notice paths pass @deepseek-ai/dsh-llm/invariant with non-negative indices', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-301-notices-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc1 = pool.getAccounts()[0]!
    const acc2 = pool.createAccountSlot('acc2')
    pool.updateAccountQuotas(acc1.id, { google: { remainingFraction: 0.8 } })
    pool.updateAccountQuotas(acc2.id, { google: { remainingFraction: 0.8 } })
    pool.setAccountUseG1Credits(acc2.id, true)
    const cfg = { ...defaultConfig(), authMode: 'pool_fallback' as const, useG1Credits: true, dispatchRetries: 3 }

    // 1. awaitWithNotices standalone -> valid closed reasoning block at index 0
    const standalone = await runWithDshInvariant((async function* () {
      let release!: (v: string) => void
      const work = new Promise<string>((r) => { release = r })
      const gen = awaitWithNotices(work, {
        intervalMs: 5,
        notice: () => {
          setTimeout(() => release('ok'), 5)
          return 'waiting-once'
        },
      })
      yield* gen
      yield { type: 'finish', reason: { kind: 'stop' } }
    })())
    assertNonNegativeChunkIndices(standalone)
    assert.deepEqual(standalone.map((c) => c.type), ['block-start', 'reasoning-delta', 'block-end', 'finish'])

    // 2. selectSessionAccountWithWait (tier-transition notice) + dispatchCredentialSlot (wait + failover + retry) sharing StatusNoticeBlock
    const cooledAcc1 = {
      ...acc1,
      cooldowns: { anthropic: { cooldownUntil: Date.now() + 60_000, reason: 'quota' as const, consecutiveFailures: 1 } },
      useG1Credits: true,
    }
    const creditsPool = {
      getAccounts: () => [cooledAcc1, acc2],
      getAccount: (id: string) => (id === acc1.id ? cooledAcc1 : acc2),
      getPoolData: () => ({ ...pool.getPoolData(), accounts: [cooledAcc1, { ...acc2, cooldowns: { anthropic: { cooldownUntil: Date.now() + 60_000, reason: 'quota' as const, consecutiveFailures: 1 } } }] }),
      isAccountEligible: () => false,
      isAccountEligibleForModel: () => false,
      explainIneligibility: () => 'cooldown' as const,
      selectAccount: () => null,
      markAccountActive: () => {},
      markCreditsAccountActive: () => {},
      setActiveAccount: () => {},
      markAuthRequired: () => {},
    } as unknown as AccountPoolManager
    const failoverPool = {
      selectAccount: () => acc2,
      markAuthRequired: () => {},
    } as unknown as AccountPoolManager

    let acquireCalls = 0
    const attemptDeps: AttemptDeps = {
      acquire: async () => {
        acquireCalls++
        if (acquireCalls === 1) throw new SlotUnavailableError('slot missing', 'account')
        if (acquireCalls === 2) throw new WaitTimeoutError('slot busy')
        return () => {}
      },
      pool: failoverPool,
      runs: undefined as never,
      store: undefined as never,
      clearInFlightPrompt: () => {},
      registerActiveRun: () => {},
      unregisterActiveRun: () => {},
      isSuperseded: () => false,
      noteNetworkFailure: () => 0,
      clearNetworkStreak: () => {},
      dropFailoverBudget: () => {},
      clearRateLimitFailover: () => {},
      sharesSingleEgress: () => false,
      lastAccountSpawnTime: new Map(),
      minSpawnIntervalMs: 0,
    }
    const attemptInput: AttemptInput = {
      cfg: { ...cfg, dispatchTimeoutMinutes: 1 },
      bin: 'agy',
      permissionMode: 'skip',
      sessionKey: 'sess-301',
      workspaceRoot: dir,
      isAux: false,
      account: acc1,
      prompt: 'hi',
      model: 'claude-opus-5-5',
      activeModel: 'claude-opus-5-5',
      effort: '',
      addDirs: [],
      persistBinding: false,
      binding: undefined,
      messages: [],
      newlySentImageIds: [],
      sessionAccountKey: 'sess-301',
      family: 'anthropic',
      signal: undefined,
      agyOnEvent: undefined,
    }

    const noticeBlock = new StatusNoticeBlock()
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, Math.min(ms ?? 0, 5))) as typeof setTimeout
    let combined: StreamChunk[]
    try {
      combined = await runWithDshInvariant((async function* () {
        yield* selectSessionAccountWithWait({
          deps: {
            pool: creditsPool,
            getConfig: () => cfg,
            store: { all: () => ({}), delete: () => {} } as never,
            catalog: {} as never,
            bin: () => 'agy',
            acquire: async () => () => {},
            runs: undefined as never,
          },
          cfg,
          options: { model: 'claude-opus-5-5', messages: [] } as never,
          model: 'claude-opus-5-5',
          isAux: false,
          isCompaction: false,
          isTitle: false,
          sessionKey: 'sess-301',
          warnOnce: () => {},
          noteSessionRouteTier: () => undefined,
          noticeBlock,
        })
        yield* dispatchCredentialSlot(attemptDeps, attemptInput, noticeBlock)
        yield* noticeBlock.close()
        const modelIdx = noticeBlock.nextBlockIndex
        yield { type: 'block-start', index: modelIdx, blockType: 'text' }
        yield { type: 'text-delta', index: modelIdx, text: 'Done' }
        yield { type: 'block-end', index: modelIdx, block: { type: 'text', text: 'Done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })())
    } finally {
      globalThis.setTimeout = realSetTimeout
    }

    assertNonNegativeChunkIndices(combined)
    assert.equal(noticeBlock.nextBlockIndex, 1)
    const assembler = new BlockAssembler()
    for (const ch of combined) assembler.push(ch)
    const blocks = assembler.blocks()
    assert.equal(blocks.length, 2)
    assert.equal(blocks[0]?.type, 'reasoning')
    assert.match((blocks[0] as { text: string }).text, /AI Credits/)
    assert.match((blocks[0] as { text: string }).text, /正在自动切换至可用账号/)
    assert.match((blocks[0] as { text: string }).text, /re-queueing/)
    assert.deepEqual(blocks[1], { type: 'text', text: 'Done' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
