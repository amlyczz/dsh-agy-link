import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../../src/common/types.ts'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import { refreshAccountQuotaPipeline, type QuotaRefreshDeps } from '../../../src/features/quota/refresh.ts'
import { probeCliPlanTierWithGate, readAgyAcpPlanTier } from '../../../src/host/agy-acp-tier.ts'
import { parseAgyUsageResult } from '../../../src/host/agy-usage.ts'
import { summaryAuthoritativelyOmitsAnthropic, summaryHasAnthropicGroup } from '../../../src/domain/quota/buckets.ts'
import { AccountPoolManager } from '../../../src/host/pool.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'

function writeFakeAcpScript(
  dir: string,
  opts: {
    name?: string
    tierCapability?: boolean
    sessions?: Array<{ sessionId: string; cwd?: string }>
    resumeTier?: { id: string; name: string } | null
    loadTier?: { id: string; name: string } | null
    newTier?: { id: string; name: string } | null
    hang?: boolean
    crash?: boolean
    logFile?: string
  },
): string {
  const scriptPath = join(dir, `${opts.name ?? 'fake-agy'}.mjs`)
  const script = `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

const cfg = ${JSON.stringify(opts)};
if (cfg.crash) process.exit(2);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function metaFor(t) {
  return t ? { _meta: { antigravity: { tier: t } } } : {};
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const entry = msg.method === 'session/resume' ? msg.method + ' ' + msg.params.cwd : msg.method;
  if (cfg.logFile) appendFileSync(cfg.logFile, entry + '\\n');
  if (cfg.hang) return;

  if (msg.method === 'initialize') {
    const caps = cfg.tierCapability === false
      ? { loadSession: true }
      : { loadSession: true, _meta: { antigravity: { tier: true } } };
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: caps } });
    return;
  }
  if (msg.method === 'authenticate') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'authenticate must not be called' } });
    return;
  }
  if (msg.method === 'session/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessions: cfg.sessions ?? [] } });
    return;
  }
  if (msg.method === 'session/resume') {
    if (cfg.resumeTier === null) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'resume failed' } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, ...metaFor(cfg.resumeTier) } });
    }
    return;
  }
  if (msg.method === 'session/load') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, ...metaFor(cfg.loadTier) } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'new-sid-1', ...metaFor(cfg.newTier) } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`
  writeFileSync(scriptPath, script, 'utf8')
  return scriptPath
}

function makeSlot(): AttemptSlot {
  return {
    armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
    releaseOnce: () => {},
  }
}

function makeAttemptInput(overrides: Partial<AttemptInput> & { workspaceRoot: string }): AttemptInput {
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as unknown as Message]
  return {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip' },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey: 'sess-tier',
    isAux: false,
    account: undefined,
    prompt: 'hi',
    model: 'gemini-4-neon',
    activeModel: 'gemini-4-neon',
    effort: '',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages,
    newlySentImageIds: [],
    sessionAccountKey: 'sess-tier',
    family: 'google',
    signal: undefined,
    agyOnEvent: undefined,
    sandbox: false,
    agent: '',
    ...overrides,
  }
}

function cleanupTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  } catch {
    // Windows handle release delay
  }
}

test('AcpProcess.openSession captures _meta.antigravity.tier across session/new, session/resume, and session/load', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-client-tier-'))
  try {
    const binNew = writeFakeAcpScript(dir, {
      name: 'new-ultra',
      newTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
    })
    const procNew = new AcpProcess({ bin: binNew, cwd: dir, permissionMode: 'skip' })
    const openedNew = await procNew.openSession({ cwd: dir })
    assert.equal(openedNew.planTier, 'ultra')
    assert.equal(procNew.observedPlanTier, 'ultra')
    await procNew.closeGracefully(500)

    const binResume = writeFakeAcpScript(dir, {
      name: 'resume-pro',
      resumeTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    })
    const procResume = new AcpProcess({ bin: binResume, cwd: dir, permissionMode: 'skip' })
    const openedResume = await procResume.openSession({ cwd: dir, resumeId: 'prev-1' })
    assert.equal(openedResume.status, 'resumed')
    assert.equal(openedResume.planTier, 'pro')
    await procResume.closeGracefully(500)

    const binLoad = writeFakeAcpScript(dir, {
      name: 'load-ultra',
      resumeTier: null,
      loadTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
    })
    const procLoad = new AcpProcess({ bin: binLoad, cwd: dir, permissionMode: 'skip' })
    const openedLoad = await procLoad.openSession({ cwd: dir, resumeId: 'prev-2' })
    assert.equal(openedLoad.status, 'loaded')
    assert.equal(openedLoad.planTier, 'ultra')
    await procLoad.closeGracefully(500)
  } finally {
    cleanupTempDir(dir)
  }
})

test('runAcpAttempt records ACP-verified planTier on success and leaves pool untouched on identity mismatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-attempt-tier-'))
  try {
    const poolMgr = new AccountPoolManager(join(dir, 'pool'))
    const acc = poolMgr.createAccountSlot('q98')
    poolMgr.updateAccountQuotas(
      acc.id,
      { google: { remainingFraction: 1, weeklyFraction: 1, description: 'Gemini 4 Neon, Gemini 4 Argon' } },
      'q98@gmail.com',
    )
    assert.equal(poolMgr.getAccount(acc.id)?.planTier, 'pro')

    const acpBin = writeFakeAcpScript(dir, {
      name: 'attempt-ultra',
      newTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
    })
    const logOk = join(dir, 'ok.log')
    writeFileSync(logOk, 'applyAuthResult: email=q98@gmail.com, authMethod=consumer\n', 'utf8')
    const store = new SessionStore(join(dir, 'sessions.json'))

    const acpPoolOk = new AcpSessionPool({
      bin: () => acpBin,
      cfg: () => defaultConfig(),
      createProcess: (o) => new AcpProcess({ ...o, logFile: logOk }),
    })
    const deps: AttemptDeps = {
      acquire: async () => () => {},
      pool: poolMgr,
      runs: new RunRegistry(),
      store,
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
      agyVersion: () => '1.5.18',
    }
    const rec = await runAcpAttempt(
      acpPoolOk,
      deps,
      makeAttemptInput({ workspaceRoot: dir, bin: acpBin, account: poolMgr.getAccount(acc.id)! }),
      makeSlot(),
    )
    assert.ok(rec)
    assert.equal(poolMgr.getAccount(acc.id)?.planTier, 'ultra')
    assert.equal(poolMgr.getAccount(acc.id)?.planTierSource, 'acp')
    const deadline = Date.now() + 3_000
    while (!(rec as { isSettled?: boolean }).isSettled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    acpPoolOk.dispose()

    // Identity mismatch during openSession must reject before persisting the foreign tier.
    const accWrong = poolMgr.createAccountSlot('other')
    poolMgr.updateAccountQuotas(
      accWrong.id,
      { google: { remainingFraction: 1, weeklyFraction: 1 } },
      'expected@gmail.com',
    )
    const logMismatch = join(dir, 'mismatch.log')
    writeFileSync(logMismatch, 'applyAuthResult: email=intruder@gmail.com, authMethod=consumer\n', 'utf8')
    const acpPoolBad = new AcpSessionPool({
      bin: () => acpBin,
      cfg: () => defaultConfig(),
      createProcess: (o) => new AcpProcess({ ...o, logFile: logMismatch }),
    })
    await runAcpAttempt(
      acpPoolBad,
      deps,
      makeAttemptInput({ workspaceRoot: dir, bin: acpBin, account: poolMgr.getAccount(accWrong.id)! }),
      makeSlot(),
    )
    assert.equal(poolMgr.getAccount(accWrong.id)?.planTier, 'pro')
    assert.equal(poolMgr.getAccount(accWrong.id)?.planTierSource, undefined)
    acpPoolBad.dispose()
  } finally {
    cleanupTempDir(dir)
  }
})

test('readAgyAcpPlanTier probes via session/list+resume or session/new, never calls authenticate, and handles errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-probe-'))
  try {
    const callsResume = join(dir, 'calls-resume.log')
    const resumeCwd = process.platform === 'win32' ? 'D:/a/b' : '/D:/a/b'
    const binResume = writeFakeAcpScript(dir, {
      name: 'probe-resume',
      sessions: [{ sessionId: 'existing-1', cwd: '/D:/a/b' }],
      resumeTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      logFile: callsResume,
    })
    assert.equal(await readAgyAcpPlanTier({ bin: binResume, env: process.env, preemptAutoUpdate: false }), 'ultra')
    const methodsResume = (await import('node:fs')).readFileSync(callsResume, 'utf8').trim().split(/\r?\n/)
    assert.deepEqual(methodsResume, ['initialize', 'session/list', `session/resume ${resumeCwd}`, 'session/close'])

    const callsNew = join(dir, 'calls-new.log')
    const binNew = writeFakeAcpScript(dir, {
      name: 'probe-new',
      sessions: [],
      newTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      logFile: callsNew,
    })
    assert.equal(await readAgyAcpPlanTier({ bin: binNew, env: process.env, preemptAutoUpdate: false }), 'pro')
    const methodsNew = (await import('node:fs')).readFileSync(callsNew, 'utf8').trim().split(/\r?\n/)
    assert.deepEqual(methodsNew, ['initialize', 'session/list', 'session/new', 'session/close'])

    const binNoCap = writeFakeAcpScript(dir, { name: 'probe-nocap', tierCapability: false })
    let unsupportedCalls = 0
    assert.equal(
      await readAgyAcpPlanTier({
        bin: binNoCap,
        env: process.env,
        preemptAutoUpdate: false,
        onUnsupported: () => { unsupportedCalls += 1 },
      }),
      null,
    )
    assert.equal(unsupportedCalls, 1, 'missing tier capability invokes onUnsupported callback')

    const binCrash = writeFakeAcpScript(dir, { name: 'probe-crash', crash: true })
    assert.equal(await readAgyAcpPlanTier({ bin: binCrash, env: process.env, preemptAutoUpdate: false }), null)

    const binHang = writeFakeAcpScript(dir, { name: 'probe-hang', hang: true })
    assert.equal(
      await readAgyAcpPlanTier({ bin: binHang, env: process.env, timeoutMs: 120, preemptAutoUpdate: false }),
      null,
    )
  } finally {
    cleanupTempDir(dir)
  }
})

test('refreshAccountQuotaPipeline probes ACP tier on manual sync and first-time paid verification only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-refresh-acp-tier-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('q98')
    pool.updateAccountQuotas(
      acc.id,
      { google: { remainingFraction: 1, weeklyFraction: 1, description: 'Gemini 4 Neon, Gemini 4 Argon' } },
      'q98@gmail.com',
    )
    let probeCalls = 0
    const makeDeps = (acpResult: 'ultra' | 'pro' | null): QuotaRefreshDeps => ({
      pool,
      shouldUseCli: () => true,
      readCliUsageFamilies: async () => ({
        google: {
          remainingFraction: 0.99,
          resetTime: new Date(Date.now() + 3_600_000).toISOString(),
          weeklyFraction: 0.99,
          weeklyResetTime: new Date(Date.now() + 5 * 86_400_000).toISOString(),
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon',
          updatedAt: Date.now(),
        },
      }),
      lastCliUsageGroups: () => [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon',
          buckets: [
            { id: 'gemini-5h', window: '5h', remainingFraction: 0.99 },
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99 },
          ],
        },
      ],
      readCliPlanTier: async () => {
        probeCalls += 1
        return acpResult
      },
      getValidAccessToken: async () => null,
      proxyFor: () => undefined,
      fetchUserInfo: async () => null,
      fetchQuotaSummary: async () => null,
      fetchAvailableModels: async () => null,
      fetchUserQuota: async () => null,
      getTokenFilePath: () => join(acc.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => 'q98@gmail.com',
      readPrimaryCredential: () => null,
      writePrimaryCredential: () => true,
      credentialFingerprint: () => null,
    })

    // 1. First background poll on unverified 'pro' probes once and upgrades to ACP 'ultra'.
    await refreshAccountQuotaPipeline(makeDeps('ultra'), pool.getAccount(acc.id)!, false)
    assert.equal(probeCalls, 1)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'ultra')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')

    // 2. Subsequent background poll (even beyond 10s cache window) skips ACP probe and preserves 'ultra'.
    const cur = pool.getAccount(acc.id)!
    cur.quotas.google!.updatedAt = Date.now() - 60_000
    await refreshAccountQuotaPipeline(makeDeps('pro'), cur, false)
    assert.equal(probeCalls, 1, 'already ACP-verified accounts skip background ACP probe')
    assert.equal(pool.getAccount(acc.id)?.planTier, 'ultra')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')

    // 3. Manual sync (force = true) re-verifies against ACP.
    await refreshAccountQuotaPipeline(makeDeps('pro'), pool.getAccount(acc.id)!, true)
    assert.equal(probeCalls, 2)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'pro')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')

    // 4. Pinned override skips ACP probe even on manual sync.
    pool.setPlanTierOverride(acc.id, 'ultra')
    await refreshAccountQuotaPipeline(makeDeps('pro'), pool.getAccount(acc.id)!, true)
    assert.equal(probeCalls, 2)
  } finally {
    cleanupTempDir(dir)
  }
})

test('idle paid Pro and Ultra accounts (100% 5h resetting in 5h) never flap to Free across manual/background polls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-paid-tier-'))
  try {
    const pool = new AccountPoolManager(dir)
    const proAcc = pool.createAccountSlot('dao')
    const ultraAcc = pool.createAccountSlot('hand')
    const corruptedAcc = pool.createAccountSlot('alb')
    pool.setAccountPlanTier(corruptedAcc.id, 'free', 'inferred')

    const makeIdleDeps = (accDir: string, email: string, acpResult: 'pro' | 'ultra' | null): QuotaRefreshDeps => {
      const now = Date.now()
      const reset5h = new Date(now + 4.99 * 3_600_000).toISOString()
      const resetWeekly = new Date(now + 6 * 86_400_000).toISOString()
      return {
        pool,
        shouldUseCli: () => true,
        readCliUsageFamilies: async () => ({
          google: {
            remainingFraction: 1,
            resetTime: reset5h,
            weeklyFraction: 0.999,
            weeklyResetTime: resetWeekly,
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon',
            updatedAt: now,
          },
        }),
        lastCliUsageGroups: () => [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon',
            buckets: [
              { id: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: reset5h },
              { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.999, resetTime: resetWeekly },
            ],
          },
        ],
        readCliPlanTier: async () => acpResult,
        getValidAccessToken: async () => null,
        proxyFor: () => undefined,
        fetchUserInfo: async () => null,
        fetchQuotaSummary: async () => null,
        fetchAvailableModels: async () => null,
        fetchUserQuota: async () => null,
        getTokenFilePath: () => join(accDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        detectEmailFromLogs: () => email,
        readPrimaryCredential: () => null,
        writePrimaryCredential: () => true,
        credentialFingerprint: () => null,
      }
    }

    // 1. Idle Pro stays Pro (planTierSource: 'acp') across manual sync + later background poll.
    await refreshAccountQuotaPipeline(makeIdleDeps(proAcc.dir, 'dao@gmail.com', 'pro'), pool.getAccount(proAcc.id)!, true)
    assert.equal(pool.getAccount(proAcc.id)?.planTier, 'pro')
    assert.equal(pool.getAccount(proAcc.id)?.planTierSource, 'acp')
    pool.getAccount(proAcc.id)!.quotas.google!.updatedAt = Date.now() - 60_000
    await refreshAccountQuotaPipeline(makeIdleDeps(proAcc.dir, 'dao@gmail.com', 'pro'), pool.getAccount(proAcc.id)!, false)
    assert.equal(pool.getAccount(proAcc.id)?.planTier, 'pro')
    assert.equal(pool.getAccount(proAcc.id)?.planTierSource, 'acp')

    // 2. Idle Ultra stays Ultra (planTierSource: 'acp') on background poll even without re-probing ACP.
    pool.setAccountPlanTier(ultraAcc.id, 'ultra', 'acp')
    await refreshAccountQuotaPipeline(makeIdleDeps(ultraAcc.dir, 'hand@gmail.com', null), pool.getAccount(ultraAcc.id)!, false)
    assert.equal(pool.getAccount(ultraAcc.id)?.planTier, 'ultra')
    assert.equal(pool.getAccount(ultraAcc.id)?.planTierSource, 'acp')

    // 3. Previously corrupted 'free' idle Pro account self-heals on background poll via ACP probe.
    await refreshAccountQuotaPipeline(makeIdleDeps(corruptedAcc.dir, 'alb@gmail.com', 'pro'), pool.getAccount(corruptedAcc.id)!, false)
    assert.equal(pool.getAccount(corruptedAcc.id)?.planTier, 'pro')
    assert.equal(pool.getAccount(corruptedAcc.id)?.planTierSource, 'acp')

    // 4. REST transient partial failure (summary failed, only weekly model fallback) must not downgrade Pro -> Free.
    const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
    const restPartialDeps: QuotaRefreshDeps = {
      pool,
      shouldUseCli: () => false,
      readCliUsageFamilies: async () => null,
      getValidAccessToken: async () => 'tok-1',
      proxyFor: () => undefined,
      fetchUserInfo: async () => ({ email: 'dao@gmail.com' }),
      fetchQuotaSummary: async () => null,
      summaryFailure: () => ({ kind: 'network', status: 0, detail: 'ECONNRESET' }),
      fetchAvailableModels: async () => ({
        models: { 'gemini-4-neon': { quotaInfo: { remainingFraction: 0.99, resetTime: weeklyReset } } },
      }),
      fetchUserQuota: async () => null,
      getTokenFilePath: () => join(proAcc.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => 'dao@gmail.com',
      readPrimaryCredential: () => null,
      writePrimaryCredential: () => true,
      credentialFingerprint: () => null,
    }
    pool.getAccount(proAcc.id)!.quotas.google!.updatedAt = Date.now() - 60_000
    await refreshAccountQuotaPipeline(restPartialDeps, pool.getAccount(proAcc.id)!, false)
    assert.equal(pool.getAccount(proAcc.id)?.planTier, 'pro')
    assert.equal(pool.getAccount(proAcc.id)?.planTierSource, 'acp')
  } finally {
    cleanupTempDir(dir)
  }
})

test('downgraded Pro clears stale anthropic row, resolves Free/Plus/Pro Trial via ACP, and skips repeat background probes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-downgrade-starter-tier-'))
  try {
    const pool = new AccountPoolManager(dir)
    const freeAcc = pool.createAccountSlot('free-slot')
    const plusAcc = pool.createAccountSlot('plus-slot')
    const trialAcc = pool.createAccountSlot('trial-slot')

    const staleAnthropic = {
      remainingFraction: 1,
      weeklyFraction: 0,
      weeklyResetTime: '2026-12-01T18:41:42Z',
      description: 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6',
      updatedAt: Date.now() - 5 * 86_400_000,
    }
    pool.updateAccountQuotas(freeAcc.id, { google: { weeklyFraction: 0.99 }, anthropic: staleAnthropic }, 'free@example.com')
    pool.setAccountPlanTier(freeAcc.id, 'pro', 'inferred')
    pool.updateAccountQuotas(plusAcc.id, { google: { weeklyFraction: 0.99 }, anthropic: staleAnthropic }, 'plus@example.com')
    pool.setAccountPlanTier(plusAcc.id, 'pro', 'inferred')
    pool.updateAccountQuotas(trialAcc.id, { google: { weeklyFraction: 0.99 }, anthropic: staleAnthropic }, 'trial@example.com')
    pool.setAccountPlanTier(trialAcc.id, 'pro', 'inferred')

    const makeWeeklyDeps = (
      accDir: string,
      email: string,
      acpAnswer: () => Promise<'free' | 'plus' | 'pro-trial' | null>,
      with5h = false,
    ): QuotaRefreshDeps => {
      const now = Date.now()
      const reset5h = new Date(now + 4.99 * 3_600_000).toISOString()
      const resetWeekly = new Date(now + 6 * 86_400_000).toISOString()
      return {
        pool,
        shouldUseCli: () => true,
        readCliUsageFamilies: async () => ({
          google: {
            ...(with5h ? { remainingFraction: 1, resetTime: reset5h } : {}),
            weeklyFraction: 0.99,
            weeklyResetTime: resetWeekly,
            description: 'Models within this group: Gemini 4 Hydrogen',
            updatedAt: now,
          },
        }),
        lastCliUsageGroups: () => [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Hydrogen',
            buckets: [
              ...(with5h ? [{ id: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: reset5h }] : []),
              { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: resetWeekly },
            ],
          },
        ],
        readCliPlanTier: acpAnswer,
        planTierReverifyDue: () => false,
        getValidAccessToken: async () => null,
        proxyFor: () => undefined,
        fetchUserInfo: async () => null,
        fetchQuotaSummary: async () => null,
        fetchAvailableModels: async () => null,
        fetchUserQuota: async () => null,
        getTokenFilePath: () => join(accDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        detectEmailFromLogs: () => email,
        readPrimaryCredential: () => null,
        writePrimaryCredential: () => true,
        credentialFingerprint: () => null,
      }
    }

    // 1. Even if ACP probe returns null, downgraded Pro -> Free sticks and stale anthropic is cleared.
    await refreshAccountQuotaPipeline(makeWeeklyDeps(freeAcc.dir, 'free@example.com', async () => null), pool.getAccount(freeAcc.id)!, false)
    assert.equal(pool.getAccount(freeAcc.id)?.quotas.anthropic, undefined)
    assert.equal(pool.getAccount(freeAcc.id)?.planTier, 'free')

    // 2. When ACP confirms 'free', it locks as ACP-verified and stops re-probing while fresh.
    pool.getAccount(freeAcc.id)!.quotas.google!.updatedAt = Date.now() - 60_000
    let freeProbes = 0
    await refreshAccountQuotaPipeline(makeWeeklyDeps(freeAcc.dir, 'free@example.com', async () => { freeProbes += 1; return 'free' }), pool.getAccount(freeAcc.id)!, false)
    assert.equal(freeProbes, 1)
    assert.equal(pool.getAccount(freeAcc.id)?.planTier, 'free')
    assert.equal(pool.getAccount(freeAcc.id)?.planTierSource, 'acp')
    pool.getAccount(freeAcc.id)!.quotas.google!.updatedAt = Date.now() - 60_000
    await refreshAccountQuotaPipeline(makeWeeklyDeps(freeAcc.dir, 'free@example.com', async () => { freeProbes += 1; return 'free' }), pool.getAccount(freeAcc.id)!, false)
    assert.equal(freeProbes, 1, 'ACP-verified free skips repeat background probes while fresh')

    // 3. Plus account with weekly-only /usage resolves to 'plus' via ACP and stays 'plus' without repeat probes.
    let plusProbes = 0
    await refreshAccountQuotaPipeline(makeWeeklyDeps(plusAcc.dir, 'plus@example.com', async () => { plusProbes += 1; return 'plus' }), pool.getAccount(plusAcc.id)!, false)
    assert.equal(plusProbes, 1)
    assert.equal(pool.getAccount(plusAcc.id)?.quotas.anthropic, undefined)
    assert.equal(pool.getAccount(plusAcc.id)?.planTier, 'plus')
    assert.equal(pool.getAccount(plusAcc.id)?.planTierSource, 'acp')
    pool.getAccount(plusAcc.id)!.quotas.google!.updatedAt = Date.now() - 60_000
    await refreshAccountQuotaPipeline(makeWeeklyDeps(plusAcc.dir, 'plus@example.com', async () => { plusProbes += 1; return 'plus' }), pool.getAccount(plusAcc.id)!, false)
    assert.equal(plusProbes, 1, 'ACP-verified plus skips repeat background probes while fresh')
    assert.equal(pool.getAccount(plusAcc.id)?.planTier, 'plus')

    // 4. Pro Trial account resolves to 'pro-trial' via ACP and stays 'pro-trial' across later polls.
    let trialProbes = 0
    await refreshAccountQuotaPipeline(makeWeeklyDeps(trialAcc.dir, 'trial@example.com', async () => { trialProbes += 1; return 'pro-trial' }, true), pool.getAccount(trialAcc.id)!, false)
    assert.equal(trialProbes, 1)
    assert.equal(pool.getAccount(trialAcc.id)?.quotas.anthropic, undefined)
    assert.equal(pool.getAccount(trialAcc.id)?.planTier, 'pro-trial')
    assert.equal(pool.getAccount(trialAcc.id)?.planTierSource, 'acp')
    pool.getAccount(trialAcc.id)!.quotas.google!.updatedAt = Date.now() - 60_000
    await refreshAccountQuotaPipeline(makeWeeklyDeps(trialAcc.dir, 'trial@example.com', async () => { trialProbes += 1; return 'pro-trial' }, true), pool.getAccount(trialAcc.id)!, false)
    assert.equal(trialProbes, 1)
    assert.equal(pool.getAccount(trialAcc.id)?.planTier, 'pro-trial')
  } finally {
    cleanupTempDir(dir)
  }
})

test('REST authoritative summary without Anthropic clears stale row even when modelsCatalog has Claude fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rest-stale-anthropic-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('rest-downgrade')
    const now = Date.now()
    const weeklyReset = new Date(now + 6 * 86_400_000).toISOString()
    const fiveHourReset = new Date(now + 3 * 3_600_000).toISOString()
    pool.updateAccountQuotas(
      acc.id,
      {
        google: { weeklyFraction: 0.99, updatedAt: now - 86_400_000 },
        anthropic: {
          remainingFraction: 1,
          weeklyFraction: 0,
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          updatedAt: now - 5 * 86_400_000,
        },
      },
      'rest@example.com',
    )
    pool.setAccountPlanTier(acc.id, 'pro', 'inferred')

    const deps: QuotaRefreshDeps = {
      pool,
      shouldUseCli: () => false,
      readCliUsageFamilies: async () => null,
      getValidAccessToken: async () => 'tok-rest',
      proxyFor: () => undefined,
      fetchUserInfo: async () => ({ email: 'rest@example.com' }),
      fetchQuotaSummary: async () => ({
        groups: [
          {
            displayName: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Hydrogen',
            buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.98, resetTime: weeklyReset }],
          },
        ],
      }),
      fetchAvailableModels: async () => ({
        models: {
          'gemini-4-hydrogen-sonar': { quotaInfo: { remainingFraction: 0.98, resetTime: weeklyReset } },
          'claude-sonnet-5-5-medium': { quotaInfo: { remainingFraction: 1, resetTime: fiveHourReset } },
        },
      }),
      fetchUserQuota: async () => null,
      getTokenFilePath: () => join(acc.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => 'rest@example.com',
      readPrimaryCredential: () => null,
      writePrimaryCredential: () => true,
      credentialFingerprint: () => null,
    }

    await refreshAccountQuotaPipeline(deps, pool.getAccount(acc.id)!, false)
    assert.equal(pool.getAccount(acc.id)?.quotas.anthropic, undefined, 'model fallback must not resurrect omitted anthropic row')
    assert.equal(pool.getAccount(acc.id)?.planTier, 'free')

    // Regression: when REST summary fails (`summary: null`), prior anthropic row must survive!
    const accTransient = pool.createAccountSlot('rest-summary-null')
    const priorAnthropic = {
      remainingFraction: 0.77,
      resetTime: fiveHourReset,
      weeklyFraction: 0.88,
      description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      updatedAt: now - 120_000,
    }
    pool.updateAccountQuotas(
      accTransient.id,
      {
        google: { remainingFraction: 0.9, resetTime: fiveHourReset, weeklyFraction: 0.95, updatedAt: now - 120_000 },
        anthropic: priorAnthropic,
      },
      'transient@example.com',
    )
    pool.setAccountPlanTier(accTransient.id, 'pro', 'acp')
    const nullSummaryDeps: QuotaRefreshDeps = {
      ...deps,
      fetchUserInfo: async () => ({ email: 'transient@example.com' }),
      fetchQuotaSummary: async () => null,
      summaryFailure: () => ({ kind: 'network', status: 0, detail: 'ECONNRESET' }),
      getTokenFilePath: () => join(accTransient.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => 'transient@example.com',
    }
    await refreshAccountQuotaPipeline(nullSummaryDeps, pool.getAccount(accTransient.id)!, false)
    assert.ok(pool.getAccount(accTransient.id)?.quotas.anthropic, 'summary: null must preserve last-known-good anthropic row')
    assert.equal(pool.getAccount(accTransient.id)?.quotas.anthropic?.remainingFraction, 0.77)
    assert.equal(pool.getAccount(accTransient.id)?.planTier, 'pro')

    // Regression: legacy top-level `summary.buckets` (wrapped as generic 'Quota') and
    // unrecognized group taxonomies must NEVER delete cached anthropic rows.
    const legacySummary = {
      buckets: [
        { bucketId: 'claude-5h', displayName: 'Claude', window: '5h', remainingFraction: 0.9, resetTime: fiveHourReset },
      ],
    }
    assert.equal(
      summaryHasAnthropicGroup([{ displayName: 'Quota', buckets: legacySummary.buckets }]),
      true,
      'bucket-level claude id/label is recognized as anthropic',
    )
    assert.equal(
      summaryAuthoritativelyOmitsAnthropic(legacySummary, [{ displayName: 'Quota', buckets: legacySummary.buckets }]),
      false,
      'legacy top-level summary.buckets never authoritatively omits anthropic',
    )
    assert.equal(
      summaryAuthoritativelyOmitsAnthropic(
        {
          groups: [
            { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly' }] },
            { displayName: 'Partner Models', buckets: [{ bucketId: '3p-5h' }] },
          ],
        },
        [
          { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly' }] },
          { displayName: 'Partner Models', buckets: [{ bucketId: '3p-5h' }] },
        ],
      ),
      false,
      'unrecognized group taxonomy (even with generic 3p bucket) never authoritatively omits anthropic',
    )
    assert.equal(
      summaryAuthoritativelyOmitsAnthropic(
        { groups: [{ displayName: 'Gemini Models', buckets: [] }] },
        [{ displayName: 'Gemini Models', buckets: [] }],
      ),
      false,
      'empty-bucket groups fail completeness guard and never authoritatively omit anthropic',
    )

    // Regression: explicit GPT-only member list under legacy "Claude and GPT models" title
    // with generic `3p-*` buckets must NOT be overridden back to Anthropic.
    const gptOnlySummary = {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Hydrogen',
          buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.98, resetTime: weeklyReset }],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: GPT-OSS 120B',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0.9, resetTime: fiveHourReset },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.95, resetTime: weeklyReset },
          ],
        },
      ],
    }
    assert.equal(summaryHasAnthropicGroup(gptOnlySummary.groups), false, 'explicit GPT-only member list overrides generic 3p-* buckets')
    assert.equal(summaryAuthoritativelyOmitsAnthropic(gptOnlySummary, gptOnlySummary.groups), true)

    const accGptOnly = pool.createAccountSlot('rest-gpt-only')
    pool.updateAccountQuotas(
      accGptOnly.id,
      {
        google: { weeklyFraction: 0.99, updatedAt: now - 120_000 },
        anthropic: priorAnthropic,
      },
      'gptonly@example.com',
    )
    const gptOnlyDeps: QuotaRefreshDeps = {
      ...deps,
      fetchUserInfo: async () => ({ email: 'gptonly@example.com' }),
      fetchQuotaSummary: async () => gptOnlySummary,
      getTokenFilePath: () => join(accGptOnly.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => 'gptonly@example.com',
    }
    await refreshAccountQuotaPipeline(gptOnlyDeps, pool.getAccount(accGptOnly.id)!, false)
    assert.equal(pool.getAccount(accGptOnly.id)?.quotas.anthropic, undefined, 'GPT-only member list + 3p-* buckets clears stale anthropic')
    assert.ok(pool.getAccount(accGptOnly.id)?.quotas.openai, 'GPT-only member list retains openai quota')

    const accLegacy = pool.createAccountSlot('rest-legacy-buckets')
    pool.updateAccountQuotas(
      accLegacy.id,
      {
        google: { remainingFraction: 0.9, resetTime: fiveHourReset, weeklyFraction: 0.95, updatedAt: now - 120_000 },
        anthropic: priorAnthropic,
      },
      'legacy@example.com',
    )
    pool.setAccountPlanTier(accLegacy.id, 'pro', 'acp')
    const legacyBucketDeps: QuotaRefreshDeps = {
      ...deps,
      fetchUserInfo: async () => ({ email: 'legacy@example.com' }),
      fetchQuotaSummary: async () => legacySummary,
      getTokenFilePath: () => join(accLegacy.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => 'legacy@example.com',
    }
    await refreshAccountQuotaPipeline(legacyBucketDeps, pool.getAccount(accLegacy.id)!, false)
    assert.ok(pool.getAccount(accLegacy.id)?.quotas.anthropic, 'legacy top-level summary.buckets must preserve anthropic row')
    assert.equal(pool.getAccount(accLegacy.id)?.planTier, 'pro')
  } finally {
    cleanupTempDir(dir)
  }
})

test('CLI partial or text-table /usage preserves prior anthropic row instead of deleting Claude access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cli-partial-usage-'))
  try {
    assert.equal(
      parseAgyUsageResult(JSON.stringify({
        event: 'command_result',
        command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9 }] }] } },
      }))?.authoritative,
      true,
    )
    assert.equal(parseAgyUsageResult('Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-12T23:34:58Z\n')?.authoritative, false)

    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('partial-cli')
    const now = Date.now()
    const priorAnthropic = {
      remainingFraction: 0.82,
      resetTime: new Date(now + 2 * 3_600_000).toISOString(),
      weeklyFraction: 0.9,
      description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      updatedAt: now - 120_000,
    }
    pool.updateAccountQuotas(
      acc.id,
      {
        google: { remainingFraction: 0.9, weeklyFraction: 0.9, updatedAt: now - 120_000 },
        anthropic: priorAnthropic,
      },
      'partial@example.com',
    )

    const makePartialDeps = (authoritative: boolean | undefined, groups: QuotaRefreshDeps['lastCliUsageGroups']): QuotaRefreshDeps => ({
      pool,
      shouldUseCli: () => true,
      readCliUsageFamilies: async () => ({
        google: {
          remainingFraction: 0.88,
          weeklyFraction: 0.89,
          updatedAt: Date.now(),
        },
      }),
      lastCliUsageGroups: groups,
      lastCliUsageAuthoritative: () => authoritative,
      getValidAccessToken: async () => null,
      proxyFor: () => undefined,
      fetchUserInfo: async () => null,
      fetchQuotaSummary: async () => null,
      fetchAvailableModels: async () => null,
      fetchUserQuota: async () => null,
      getTokenFilePath: () => join(acc.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => 'partial@example.com',
      readPrimaryCredential: () => null,
      writePrimaryCredential: () => true,
      credentialFingerprint: () => null,
    })

    // 1. Plain-text table fallback (authoritative === false) preserves anthropic.
    await refreshAccountQuotaPipeline(
      makePartialDeps(false, () => [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.89 }] }]),
      pool.getAccount(acc.id)!,
      false,
    )
    assert.deepEqual(pool.getAccount(acc.id)?.quotas.anthropic, priorAnthropic)

    // 2. Partial family map with no raw groups preserves anthropic.
    pool.getAccount(acc.id)!.quotas.google!.updatedAt = Date.now() - 60_000
    await refreshAccountQuotaPipeline(makePartialDeps(undefined, () => undefined), pool.getAccount(acc.id)!, false)
    assert.deepEqual(pool.getAccount(acc.id)?.quotas.anthropic, priorAnthropic)
  } finally {
    cleanupTempDir(dir)
  }
})

test('probeCliPlanTierWithGate invokes onProbeFailed only after an actual probe attempt, not on gate skips', async () => {
  const isolatedAcc = {
    id: 'acc-gate',
    alias: 'gate',
    dir: join(tmpdir(), 'agy-gate-acc'),
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
  } as ManagedAccount

  let failed = 0
  const base = {
    account: isolatedAcc,
    agyVersion: '1.5.18',
    env: process.env,
    preemptAutoUpdate: false,
    skipUntil: new Map<string, number>(),
    cliSlotHoldsAccount: async () => true,
    prepareCliToken: async () => true,
    onProbeFailed: () => { failed += 1 },
  }

  // Missing binary -> gate skip, NOT a probe failure.
  assert.equal(await probeCliPlanTierWithGate({ ...base, bin: null, readTier: async () => null }), null)
  assert.equal(failed, 0)

  // Token prep skipped -> gate skip, NOT a probe failure.
  assert.equal(
    await probeCliPlanTierWithGate({ ...base, bin: 'agy', prepareCliToken: async () => false, readTier: async () => null }),
    null,
  )
  assert.equal(failed, 0)

  // Real probe ran and returned null -> records probe failure.
  assert.equal(await probeCliPlanTierWithGate({ ...base, bin: 'agy', readTier: async () => null }), null)
  assert.equal(failed, 1)
})
