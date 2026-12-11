import { EventEmitter } from 'node:events'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../src/common/types.ts'
import type { AcpProcess } from '../../src/features/acp/index.ts'
import { RunRegistry } from '../../src/host/run-registry.ts'
import type { SessionStore } from '../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../src/provider/attempt.ts'

export async function waitSettled(rec: { isSettled?: boolean }, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (rec.isSettled !== true && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15))
  }
}

export function makeDeps(store: SessionStore, overrides: Partial<AttemptDeps> = {}): AttemptDeps {
  return {
    acquire: async () => () => {},
    runs: new RunRegistry(),
    store,
    clearInFlightPrompt: () => {},
    registerActiveRun: () => {},
    unregisterActiveRun: () => {},
    isSuperseded: () => false,
    noteNetworkFailure: () => 1,
    clearNetworkStreak: () => {},
    dropFailoverBudget: () => {},
    clearRateLimitFailover: () => {},
    sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
    ...overrides,
  }
}

export function makeInput(dir: string, overrides: Partial<AttemptInput> = {}): AttemptInput {
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'check status' }] } as unknown as Message]
  return {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip' },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey: 'sess-banner',
    workspaceRoot: dir,
    isAux: false,
    account: undefined,
    prompt: 'check status',
    model: 'gemini-3.8-flash',
    activeModel: 'gemini-3.8-flash',
    effort: '',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages,
    newlySentImageIds: [],
    sessionAccountKey: 'sess-banner',
    family: 'google',
    signal: undefined,
    agyOnEvent: undefined,
    sandbox: false,
    agent: '',
    ...overrides,
  }
}

export function makeSlot(): AttemptSlot {
  return {
    releaseOnce: () => {},
    armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
  }
}

export function makeFakeProc(
  updates: ReadonlyArray<Record<string, unknown>>,
  result: Record<string, unknown> = { stopReason: 'end_turn' },
): AcpProcess & { closed: boolean } {
  const ee = new EventEmitter() as unknown as AcpProcess & { closed: boolean }
  let alive = true
  ee.closed = false
  Object.assign(ee, {
    lastUsedAt: Date.now(),
    logFilePath: null,
    supportsImageBlocks: false,
    sessionCount: 1,
    isBusy: false,
    advertisedCommands: [],
    isAlive: () => alive,
    hasActivePrompt: () => false,
    hasOpenSession: () => true,
    stderrOffset: () => 0,
    readStderrSince: () => '',
    cancelSession: () => {},
    openSession: async () => ({ sessionId: 'sid-banner', status: 'created' as const, resumeFailed: false }),
    prompt: async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
      for (const u of updates) opts.onUpdate?.(u)
      return result
    },
    close: () => {
      alive = false
      ee.closed = true
    },
    closeGracefully: async () => {
      alive = false
      ee.closed = true
    },
  })
  return ee
}
