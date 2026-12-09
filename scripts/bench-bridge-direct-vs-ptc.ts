// Controlled A/B latency benchmark for Proposal ② (direct host dispatch vs PTC wrapper)
// powered by the Proposal ③ Flight Recorder (`BridgeCallTraceRecord`).
//
// Measures the SAME workload across three execution modes on this machine:
//   1. direct                — direct host dispatch (same allows/payload/audit/trace path)
//   2. ptc-persistent-worker — serialized `runSerializedPtc` + warm persistent Node worker IPC
//   3. ptc-cold-worker       — serialized `runSerializedPtc` + fresh Node process per `run_code`
//
// Reports p50 / p90 / p95 / p99 broken down by queueWaitMs, wrapper/worker overhead,
// toolExecMs, and end-to-end totalMs.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { BridgeSteps } from '../src/host/bridge-steps.ts'
import { startMcpBridge, type BridgeCallTraceRecord } from '../src/host/mcp-bridge.ts'

const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
const toolStepOf = (names: string[]) => ({
  declarations: names.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
})

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

function stats(values: readonly number[]) {
  return {
    n: values.length,
    p50: Number(percentile(values, 50).toFixed(2)),
    p90: Number(percentile(values, 90).toFixed(2)),
    p95: Number(percentile(values, 95).toFixed(2)),
    p99: Number(percentile(values, 99).toFixed(2)),
  }
}

/** Persistent Node worker mimicking DSH 0.2.3+ persistent PTC worker IPC + eval. */
class PersistentPtcWorker {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, (val: unknown) => void>()
  private nextId = 1

  constructor() {
    const workerCode = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', async (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        let out = '';
        const tools = new Proxy({}, {
          get: (_t, prop) => async (args) => ({ tool: String(prop), args })
        });
        const inspect = (v) => { out = typeof v === 'string' ? v : JSON.stringify(v); };
        const fn = new Function('tools', 'inspect', 'return (async () => { ' + msg.code + ' })()');
        await fn(tools, inspect);
        process.stdout.write(JSON.stringify({ id: msg.id, out }) + '\\n');
      });
    `
    this.child = spawn(process.execPath, ['-e', workerCode], { stdio: ['pipe', 'pipe', 'pipe'] })
    const rl = createInterface({ input: this.child.stdout })
    rl.on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line) as { id: number; out: string }
      const cb = this.pending.get(msg.id)
      if (cb) {
        this.pending.delete(msg.id)
        cb(msg.out)
      }
    })
  }

  run(code: string): Promise<string> {
    const id = this.nextId++
    return new Promise((resolve) => {
      this.pending.set(id, (v) => resolve(String(v)))
      this.child.stdin.write(JSON.stringify({ id, code }) + '\n')
    })
  }

  close(): void {
    this.child.kill()
  }
}

/** Cold Node worker mimicking fresh-process `run_code` execution per call. */
function runColdPtcWorker(code: string): Promise<string> {
  const runner = `
    (async () => {
      const code = process.env.PTC_CODE || '';
      let out = '';
      const tools = new Proxy({}, {
        get: (_t, prop) => async (args) => ({ tool: String(prop), args })
      });
      const inspect = (v) => { out = typeof v === 'string' ? v : JSON.stringify(v); };
      const fn = new Function('tools', 'inspect', 'return (async () => { ' + code + ' })()');
      await fn(tools, inspect);
      process.stdout.write(out);
    })();
  `
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', runner], {
      env: { ...process.env, PTC_CODE: code },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => chunks.push(c))
    child.on('error', reject)
    child.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

type Mode = 'direct-bypass' | 'ptc-persistent' | 'ptc-cold'

async function runScenario(opts: {
  label: string
  mode: Mode
  toolWorkMs: number
  concurrency: number
  batches: number
  warmupBatches: number
}) {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'bench-' + opts.mode } }
  const turnAbort = new AbortController()
  const toolNames = ['bench_tool']
  const fullSchemas = toolNames.map(schema)
  // Every scenario runs on the SAME PTC-collapsed `[run_code]` step;
  // `direct-bypass` exercises the real `ptcDirectBypass: () => true` toggle.
  const stepSchemas = [schema('run_code')]
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: stepSchemas })!
  const token = lease.bind('bench-acc')

  const persistentWorker = opts.mode === 'ptc-persistent' ? new PersistentPtcWorker() : undefined
  const workerOverheadSamples: number[] = []
  const toolExecSamples: number[] = []
  const traces: BridgeCallTraceRecord[] = []
  let recording = false

  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    ptcDirectBypass: () => opts.mode === 'direct-bypass',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (tr) => { if (recording) traces.push(tr) },
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        const call = payload.calls[0]!
        let workerMs = 0
        if (call.name === 'run_code') {
          const parsed = JSON.parse(call.arguments) as { code: string }
          const w0 = performance.now()
          if (opts.mode === 'ptc-persistent') {
            await persistentWorker!.run(parsed.code)
          } else {
            await runColdPtcWorker(parsed.code)
          }
          workerMs = performance.now() - w0
        }
        const t0 = performance.now()
        await sleep(opts.toolWorkMs)
        const tMs = performance.now() - t0
        if (recording) {
          workerOverheadSamples.push(workerMs)
          toolExecSamples.push(tMs)
        }
        return { results: [{ callId: call.id, result: { content: [{ type: 'text', text: 'ok' }] } }] }
      },
    }),
  })

  const runBatch = async () => {
    const reqs = Array.from({ length: opts.concurrency }, (_, i) =>
      fetch(bridge.url + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
        body: JSON.stringify({ dshName: 'bench_tool', arguments: { idx: i } }),
      }).then(async (r) => {
        const j = await r.json()
        if (r.status !== 200) throw new Error('unexpected status ' + r.status + ': ' + JSON.stringify(j))
      }),
    )
    await Promise.all(reqs)
  }

  try {
    for (let i = 0; i < opts.warmupBatches; i++) await runBatch()
    recording = true
    const batchWallMs: number[] = []
    for (let i = 0; i < opts.batches; i++) {
      const b0 = performance.now()
      await runBatch()
      batchWallMs.push(performance.now() - b0)
    }
    return {
      label: opts.label,
      mode: opts.mode,
      toolWorkMs: opts.toolWorkMs,
      concurrency: opts.concurrency,
      totalCalls: traces.length,
      totalMs: stats(traces.map((t) => t.timings.totalMs)),
      queueWaitMs: stats(traces.map((t) => t.timings.queueWaitMs)),
      executeMs: stats(traces.map((t) => t.timings.executeMs)),
      workerOverheadMs: stats(workerOverheadSamples),
      toolExecMs: stats(toolExecSamples),
      batchWallMs: stats(batchWallMs),
    }
  } finally {
    lease.close()
    persistentWorker?.close()
    await bridge.close()
  }
}

async function main() {
  const results = []
  // Workload A: Serial fast tool (15ms work), 25 samples
  for (const mode of ['direct-bypass', 'ptc-persistent', 'ptc-cold'] as const) {
    results.push(await runScenario({
      label: 'A: Serial fast tool (15ms, PTC step)',
      mode,
      toolWorkMs: 15,
      concurrency: 1,
      batches: mode === 'ptc-cold' ? 15 : 25,
      warmupBatches: 2,
    }))
  }
  // Workload B: 4-way concurrent burst of fast tool (15ms work), 10 batches = 40 calls
  for (const mode of ['direct-bypass', 'ptc-persistent', 'ptc-cold'] as const) {
    results.push(await runScenario({
      label: 'B: 4x Parallel fast tool (15ms, PTC step)',
      mode,
      toolWorkMs: 15,
      concurrency: 4,
      batches: mode === 'ptc-cold' ? 5 : 10,
      warmupBatches: 1,
    }))
  }
  // Workload C: 4-way concurrent burst of realistic I/O tool (120ms work), 6 batches = 24 calls
  for (const mode of ['direct-bypass', 'ptc-persistent'] as const) {
    results.push(await runScenario({
      label: 'C: 4x Parallel I/O tool (120ms, PTC step)',
      mode,
      toolWorkMs: 120,
      concurrency: 4,
      batches: 6,
      warmupBatches: 1,
    }))
  }
  console.log(JSON.stringify(results, null, 2))
}

void main()
