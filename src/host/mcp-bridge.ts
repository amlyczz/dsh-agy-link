import { isStepDisposed } from './bridge-steps.ts'
// MCP reverse bridge (v0.3): lets the spawned agy process call DSH-side
// tools. Design: the plugin runs a loopback-only HTTP endpoint
// (127.0.0.1, ephemeral port, bearer token) exposing tool schemas and
// execution; a tiny standalone stdio MCP server (dist/bridge.mjs, plain
// node, zero deps) is registered in the agy MCP registry and forwards MCP
// tool calls to that endpoint. Loopback + token keeps the surface private
// to this machine and this plugin.
//
// Two things matter for the bridge to be usable at all (issue #55):
//  1. `agy` 1.4+ reads MCP servers only from `~/.gemini/config/mcp_config.json`
//     (or a plugin's own `mcp_config.json`) — a workspace `.mcp.json` is
//     silently ignored, so that is where the entry has to go.
//  2. The host grants the step's tools to a session-specific subprocess using
//     an opaque capability. A process ID or declared session ID is not proof
//     of ownership of a model step.

import { bridgeAllows, projectBridgeTools, INTERNAL_TOOL_NAMES, toolNameBudget } from '../common/bridge-tools.ts'
import type { PluginConfig } from '../common/types.ts'
export { toMcpName } from '../common/bridge-tools.ts'
import type { BridgeStep, StepToolSet } from './bridge-steps.ts'
import { bridgeExecutePayload, type BridgeExecutePayload } from './bridge-execute-payload.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readJsonBody } from './read-json-body.ts'
import { AGY_MCP_SAFE_TOKEN_BUDGET, prepareMcpTools } from './mcp-schema.ts'
import { extractBridgeContentBlocks, resolveBridgeCallTarget, resolveStepSchemas } from './mcp-ptc.ts'
import { agyConfigHome, agyMcpConfigPath, applySchemaDoctor, BRIDGE_SERVER_KEY, invalidateToolStateCaches, makeRegistryRestore, mcpRegistryTargets, mcpServerKey, sanitizeShimPath, syncStandaloneSchemaDoctor, writePrivateMcpFile } from './mcp-registry.ts'
export { agyConfigHome, agyMcpConfigPath, mcpRegistryTargets, mcpServerKey } from './mcp-registry.ts'
import { pruneBridgeEntries, pruneDeadBridgeEntries } from './mcp-registry-prune.ts'
import { createProcessRouteAliases, handleToolChangeRoute, ToolChangeHub, waitForToolChange } from './tool-change-hub.ts'
/**
 * Every agy MCP registry file this plugin writes to: the global registry (plus
 * each pool account's isolated home, which needs its own copy) and/or the
 * workspace `.mcp.json`, by `mcpConfigScope`. One builder for both the prune and
 * the register path, so the two can never drift apart.
 */

export { pruneDeadBridgeEntries } from './mcp-registry-prune.ts'
import { annotateDeferredRetry, DEFER_EXECUTE_TOOL_NAME, isDeferredToolSignal, resolveDeferActivationArgs } from './mcp-defer.ts'
import { unwrapForeignServers } from './mcp-sanitize.ts'
import { homedir } from 'node:os'

const MCP_SERVER_KEY = BRIDGE_SERVER_KEY

/** Minimal structural view of the DSH tool registry we need. */
export interface ToolsServiceLike {
  /**
   * `scope` is a DSH Agent. Passing it matters for PTC detection: a native
   * scope has no `run_code` tool, while a PTC scope exposes it.
   */
  schemas(scope?: unknown, toolSet?: StepToolSet): Array<{ name: string; description: string; parameters: Record<string, unknown> }>
  /**
   * DSH 0.2.2+ settles a whole *batch* (`{ calls, signal, agent }`); 0.2.1 took
   * a single call (`{ callId, name, arguments, ... }`). The bridge sends a
   * payload carrying both shapes — each version ignores the fields it does not
   * read — so an upgrade or downgrade cannot silently break the bridge again.
   * (0.2.1 -> 0.2.2 did: the missing `calls` array made every bridged call die
   * inside `executeToolBatch` with `ToolBatchExecutionError`.)
   */
  execute(input: BridgeExecutePayload): Promise<unknown>
}

export interface McpBridge {
  /** Absolute path of the bridge script (dist/bridge.mjs). */
  bridgeScript: string
  /** Bearer token the bridge script must present. */
  token: string
  /** Base URL of the loopback endpoint. */
  url: string
  port: number
  /**
   * Announce that the tool set this bridge can expose may have changed
   * (issue #257). Waiting `bridge.mjs` loops wake up and forward MCP
   * `notifications/tools/list_changed` to agy, which otherwise keeps the
   * snapshot it saw when the MCP server was connected.
   */
  noteToolsChanged(): void
  /** Current change counter (tests/diagnostics). */
  toolsEpoch(): number
  /** Bind a persistent process route token to the active step route for one turn. */
  bindProcessRoute(processRoute: string, stepRoute: string): () => void
  close(): Promise<void>
}

/** Loopback request-body cap for /call. Tool arguments are tiny; this only
 * exists so a token-holding (possibly prompt-injected) agy child cannot OOM the
 * host by streaming an unbounded body. The bounded reader itself is shared with
 * the plugin's web routes (see ./read-json-body.ts). */
const MCP_MAX_BODY_BYTES = 8 * 1024 * 1024

/** Constant-time bearer comparison (the token is a shared secret). */
function bearerMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

/** Best-effort extraction of readable text from an execution result. */
function resultText(result: unknown): string {
  if (result === null || result === undefined) return ''
  const r = result as { content?: unknown; output?: unknown; text?: unknown }
  if (Array.isArray(r.content)) {
    const parts: string[] = []
    for (const b of r.content) {
      const blk = b as { type?: string; text?: unknown }
      if (blk && blk.type === 'text' && typeof blk.text === 'string') parts.push(blk.text)
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (typeof r.text === 'string') return r.text
  if (typeof r.output === 'string') return r.output
  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}

/**
 * Project one settled call out of a DSH 0.2.2 `ToolBatchResult`
 * (`{ results: [{ callId, result }] }`). A 0.2.1 single `ToolExecutionResult`
 * (no `results` array) passes through untouched, so the same bridge serves both
 * API shapes.
 */
function settledToolResult(result: unknown, callId: string): unknown {
  const results = (result as { results?: unknown } | null | undefined)?.results
  if (!Array.isArray(results)) return result
  const settled = results.find((entry) => (entry as { callId?: unknown } | null)?.callId === callId)
  const inner = (settled as { result?: unknown } | undefined)?.result
  if (inner == null) throw new Error('No settled result for this tool call')
  return inner
}

/**
 * Start the loopback endpoint. Resolves once listening. The tools service
 * may arrive later (optional service): pass a thunk.
 */
export function startMcpBridge(opts: {
  bridgeScript: string
  tools: () => ToolsServiceLike | undefined
  allowlist: () => string
  scope?: () => PluginConfig['mcpBridgeScope']
  alwaysLoadMaxBytes?: () => number
  /** Map the spawning DSH session id to the agent the call runs on behalf of. */
  resolveAgent?: (sessionId: string) => unknown | Promise<unknown>
  resolveStep?: (token: string) => BridgeStep | undefined
  log?: (msg: string) => void
  /** Max buffered request-body bytes (tests use a small value). */
  maxBodyBytes?: number
  /**
   * How long `/call` may wait for a step to rebind when a parallel sibling call
   * lands in DSH 0.2.2's `toolSet.dispose()` window (issue #291).
   */
  callRebindWaitMs?: number
}): Promise<McpBridge> {
  const toolPolicy = () => bridgeAllows(opts.scope?.() ?? 'all', opts.allowlist())
  const resolveSessionAgent = async (req: IncomingMessage): Promise<unknown> => {
    const sessionHeader = String(req.headers['x-dsh-session'] ?? '')
    const resolveSession = async (id: string): Promise<unknown> =>
      id === '' ? undefined : await Promise.resolve(opts.resolveAgent?.(id))
    const agent = await resolveSession(sessionHeader)
    if (agent === undefined && sessionHeader !== '' && !sessionHeader.startsWith('session-')) {
      return await resolveSession('session-' + sessionHeader)
    }
    return agent
  }
  const token = randomBytes(24).toString('hex')
  const toolChanges = new ToolChangeHub()
  const noteToolsChanged = (): void => toolChanges.noteChanged()
  const routeAliases = createProcessRouteAliases(noteToolsChanged)
  const bindProcessRoute = routeAliases.bind
  const server: Server = createServer((req, res) => {
    void (async () => {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const url = parsedUrl.pathname
      const auth = String(req.headers['authorization'] ?? '')
      if (!bearerMatches(auth, 'Bearer ' + token)) {
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }
      if (await handleToolChangeRoute(toolChanges, req, res, parsedUrl, sendJson)) return
      const rawRoute = String(req.headers['x-dsh-route'] ?? '')
      const resolveBoundStep = () => opts.resolveStep?.(routeAliases.resolve(rawRoute))
      let step = resolveBoundStep()
      let noStep = !!opts.resolveStep && !step
      if ((req.method === 'GET' || req.method === 'POST') && (url === '/tools' || url === '/mcp/tools')) {
        const svc = opts.tools()
        if (!svc) {
          sendJson(res, 503, { error: 'tools service unavailable' })
          return
        }
        const schemas = step ? resolveStepSchemas(step, svc) : (noStep ? [] : svc.schemas(await resolveSessionAgent(req)))
        const allows = toolPolicy()
        const rawTools = projectBridgeTools(schemas, name => allows(name) && (name !== 'run_code' || !!step), toolNameBudget(mcpServerKey((server.address() as { port?: number } | null)?.port ?? 0)))
          .map(({ name, tool }) => ({
            name,
            dshName: tool.name,
            description: tool.description,
            inputSchema: { type: 'object', ...tool.parameters },
          }))
        let tools
        try {
          tools = prepareMcpTools(rawTools, AGY_MCP_SAFE_TOKEN_BUDGET, opts.alwaysLoadMaxBytes?.() ?? 0, message => opts.log?.(message))
        } catch (err) {
          const budget = err as { code?: string; tokens?: number; limit?: number; tools?: number }
          if (budget?.code !== 'AGY_MCP_BUDGET_EXCEEDED') throw err
          sendJson(res, 503, { error: 'AGY_MCP_BUDGET_EXCEEDED', tokens: budget.tokens, limit: budget.limit, tools: budget.tools })
          return
        }
        // An empty list with no step binding is a capability state, not "every
        // tool was filtered": say so, so a client can tell the two apart
        // (issue #257). Carry the current epoch so `bridge.mjs` can park on
        // `/tools/wait` without racing a concurrent rebind. MCP clients ignore
        // unknown fields.
        sendJson(res, 200, { tools, ...(noStep ? { reason: 'no-step-binding', epoch: toolChanges.current() } : {}) })
        return;
      }
      if (req.method === 'POST' && (url === '/call' || url === '/mcp/call')) {
        const body = await readJsonBody(req, { maxBytes: opts.maxBodyBytes ?? MCP_MAX_BODY_BYTES })
        if (body.tooLarge) {
          sendJson(res, 413, { error: 'request body too large' })
          return
        }
        if (body.invalid) {
          sendJson(res, 400, { error: 'invalid JSON' })
          return
        }
        const parsed = body.value as { dshName?: unknown; arguments?: unknown }
        // `/tools` admitted this call a moment ago, so an unbound route here is
        // the DSH 0.2.2 `step/end` dispose window, not a dead session: wait for
        // the next bind instead of failing a call the client already holds a
        // route for (issue #291). Bounded, and skipped when the bridge has no
        // step resolver at all.
        if (opts.resolveStep) {
          // Re-resolve AFTER the body: a large payload lets a sibling cut the span (issue #297).
          step = resolveBoundStep(); noStep = !step; if (noStep) { await waitForToolChange(toolChanges, res, opts.callRebindWaitMs ?? 1_500); step = resolveBoundStep(); noStep = !step }
        }
        const svc = opts.tools()
        if (!svc) {
          sendJson(res, 503, { error: 'tools service unavailable' })
          return
        }
        const dshName = typeof parsed.dshName === 'string' ? parsed.dshName : ''
        if (dshName === '' || INTERNAL_TOOL_NAMES.has(dshName) || (dshName === 'run_code' && !step)) {
          sendJson(res, 400, { error: 'bad tool name' })
          return;
        }
        const stepSchemas = step ? resolveStepSchemas(step, svc) : []
        if (noStep || (step && !stepSchemas.some(tool => tool.name === dshName))) {
          sendJson(res, 403, { error: 'tool unavailable for this session step' })
          return
        }
        const callId = 'agy-mcp-' + randomUUID()
        // Audit trail: the bridge is the only path from an external agent
        // runtime into DSH tools, and it used to log nothing per call, so a
        // failed run could only be reconstructed from transcripts. Log the
        // tool, the caller and the outcome - never the arguments, which may
        // carry file contents or secrets.
        const startedAt = Date.now()
        const audit = (outcome: string): void => {
          try {
            opts.log?.('mcp call ' + dshName + ' [' + outcome + '] ' + (Date.now() - startedAt) + 'ms')
          } catch {
            /* logging must never break the call */
          }
        }
        // Enforce the allowlist at EXECUTION time, not just when listing tools.
        // The agy child holds the bridge token, so it is exactly the party that
        // mcpToolAllowlist constrains; filtering only /tools would let a
        // (possibly prompt-injected) child POST /call with an arbitrary dshName
        // and reach tools outside the allowlist. Empty allowlist = all allowed.
        const allows = toolPolicy()
        if (!allows(dshName)) {
          audit('denied: bridge scope or allowlist')
          sendJson(res, 403, { error: 'tool not allowed' })
          return
        }
        try {
          // Carry the caller: the session that spawned agy is the agent on
          // whose behalf this call runs (issue #55). Without it, tools that
          // enforce `exec.agent` reject the call.
          // The spawning session's agent (see resolveSessionAgent): without it
          // a call runs anonymously and `agent_teams` tools reject it.
          const agent = step?.agent ?? await resolveSessionAgent(req)
          // Every DSH tool receives `exec.signal`; tools that await inside their
          // body read it, so a call without one throws
          // `Cannot read properties of undefined (reading 'aborted')`.
          // Abort when the MCP client goes away so the tool can stop early.
          const controller = new AbortController()
          const abortIfOpen = (): void => {
            if (!res.writableEnded) controller.abort()
          }
          req.once('aborted', abortIfOpen)
          res.once('close', () => {
            if (!res.writableEnded) controller.abort()
          })
          // PTC mode rejects model-direct tool calls. 0.2.1 gates that on a
          // per-call `parent` token, 0.2.2 on the execution source, so keep the
          // token only for a PTC surface: native calls must not carry it (a
          // pre-execute hook treats any parent as a PTC dispatch and then looks
          // for a session-log start that a native call does not have).
          const isPtc = !step && svc.schemas(agent).some((tool) => tool.name === 'run_code')
          const execSignal = step ? AbortSignal.any([controller.signal, step.signal]) : controller.signal
          const executeOnce = async (
            targetName: string,
            targetArgs: unknown,
            cid: string,
          ): Promise<{ settled?: unknown; err?: unknown }> => {
            try {
              const call = resolveBridgeCallTarget(step, targetName, targetArgs)
              const invoke = () => svc.execute(bridgeExecutePayload({
                callId: cid, name: call.name, args: call.args, signal: execSignal,
                step, agent, isPtc, allows,
              }))
              const result = await (step?.runInInitiator ? step.runInInitiator(invoke) : invoke())
              if (step && !Array.isArray((result as { results?: unknown } | null)?.results)) {
                throw new Error('The host returned no tool batch for this step')
              }
              return { settled: settledToolResult(result, cid) }
            } catch (err) {
              return { err }
            }
          }

          let first = await executeOnce(dshName, parsed.arguments ?? {}, callId)
          // Disposed between validation and dispatch; ToolNotFoundError precedes the body, so one retry is safe.
          const staleUnknown = first.err !== undefined && opts.resolveStep && isStepDisposed(step) && /unknown tool/i.test(first.err instanceof Error ? first.err.message : String(first.err))
          if (staleUnknown) {
            await waitForToolChange(toolChanges, res, opts.callRebindWaitMs ?? 1_500); step = resolveBoundStep(); noStep = !step
            if (step) first = await executeOnce(dshName, parsed.arguments ?? {}, callId)
          }
          const firstFailed = first.err !== undefined || Boolean((first.settled as { isError?: boolean } | null)?.isError)
          if (firstFailed) {
            const failSignal = first.settled ?? first.err
            const failText = first.settled !== undefined
              ? resultText(first.settled)
              : (first.err instanceof Error ? first.err.message : String(first.err))
            const deferArgs = isDeferredToolSignal(failSignal, failText) && !execSignal.aborted
              ? resolveDeferActivationArgs({
                  targetToolName: dshName,
                  admittedSchemas: step ? stepSchemas : svc.schemas(agent),
                  allows,
                })
              : null

            if (deferArgs !== null) {
              audit('deferred: activating via ' + DEFER_EXECUTE_TOOL_NAME)
              const activation = await executeOnce(DEFER_EXECUTE_TOOL_NAME, deferArgs, 'agy-mcp-' + randomUUID())
              const actFailed = activation.err !== undefined || Boolean((activation.settled as { isError?: boolean } | null)?.isError)
              if (actFailed || execSignal.aborted) {
                const actErr = activation.settled !== undefined ? resultText(activation.settled) : String(activation.err ?? 'aborted')
                audit('deferred-activate-failed: ' + actErr.slice(0, 160))
                sendJson(res, 422, { ok: false, error: `${failText} (${DEFER_EXECUTE_TOOL_NAME}: ${actErr})` })
                return
              }
              const retried = await executeOnce(dshName, parsed.arguments ?? {}, 'agy-mcp-' + randomUUID())
              const retryFailed = retried.err !== undefined || Boolean((retried.settled as { isError?: boolean } | null)?.isError)
              if (retryFailed) {
                const retryErr = retried.settled !== undefined ? resultText(retried.settled) : String(retried.err)
                audit('deferred-retry-failed: ' + retryErr.slice(0, 200))
                sendJson(res, 422, { ok: false, error: retryErr })
                return
              }
              audit('deferred-retried caller=' + (agent === undefined ? 'none' : 'agent'))
              const rawContent = extractBridgeContentBlocks(retried.settled)
              const annotated = annotateDeferredRetry(resultText(retried.settled), rawContent, dshName)
              sendJson(res, 200, {
                ok: true,
                text: annotated.text,
                ...(annotated.content ? { content: annotated.content } : {}),
              })
              return
            }

            audit((first.settled !== undefined ? 'tool returned error' : 'failed: ' + failText).slice(0, 200))
            sendJson(res, 422, { ok: false, error: failText })
            return
          }

          audit('ok caller=' + (agent === undefined ? 'none' : 'agent'))
          const content = extractBridgeContentBlocks(first.settled)
          sendJson(res, 200, {
            ok: true,
            text: resultText(first.settled),
            ...(content ? { content } : {}),
          })
        } catch (e) {
          audit('failed: ' + String(e).slice(0, 200))
          sendJson(res, 422, { ok: false, error: String(e) })
        }
        return;
      }
      sendJson(res, 404, { error: 'not found' })
    })().catch(() => {
      try { sendJson(res, 500, { error: 'internal' }) } catch { /* closed */ }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.unref()
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      opts.log?.('mcp bridge listening on 127.0.0.1:' + port)
      resolve({
        bridgeScript: opts.bridgeScript,
        token,
        url: 'http://127.0.0.1:' + port,
        port,
        noteToolsChanged,
        toolsEpoch: () => toolChanges.current(),
        bindProcessRoute,
        close: () => new Promise<void>((done) => {
          routeAliases.clear()
          toolChanges.releaseAll()
          server.close(() => done())
        }),
      })
    })
  })
}

/**
 * The `mcpServers` entry that points Antigravity at our stdio bridge.
 *
 * On the DSH desktop build `execPath` is the ELECTRON binary, so launching the
 * bridge that way started a second Electron instance whose window stole focus
 * every time a tool call spawned the server (issue #140). `ELECTRON_RUN_AS_NODE`
 * makes that same binary behave as a plain Node process; a real `node` binary
 * ignores it, so it is only added when the host actually is Electron.
 */
export function mcpServerEntry(
  bridge: McpBridge,
  execPath: string,
  isElectron: boolean,
): { type: 'stdio'; command: string; args: string[]; env: Record<string, string> } {
  return {
    type: 'stdio',
    command: execPath,
    args: [bridge.bridgeScript],
    env: {
      DSH_MCP_URL: bridge.url,
      DSH_MCP_TOKEN: bridge.token,
      DSH_MCP_PID: String(process.pid),
      ...(isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
  }
}

/** ACP uses a list of environment variables instead of the registry's env object. */
export function acpMcpServer(bridge: McpBridge, route: string) {
  const { command, args, env } = mcpServerEntry(bridge, process.execPath, process.versions.electron !== undefined)
  return {
    name: mcpServerKey(bridge.port),
    command,
    args,
    env: Object.entries({ ...env, DSH_MCP_ROUTE: route }).map(([name, value]) => ({ name, value })),
  }
}

export interface BridgeRegistryState {
  bridge: McpBridge | null
  restores: Array<() => void>
  doctorRestores?: Array<() => void>
  /** Optional host logger (schema-doctor wrap decisions are worth a line). */
  log?: (message: string) => void
}

/** Absolute path of the schema-doctor shim that ships next to the bridge. */
export { sanitizeShimPath, syncStandaloneSchemaDoctor }

const registeredFilesByBridge = new WeakMap<McpBridge, Map<string, boolean>>()

/**
 * Idempotently register the MCP bridge into `file` and record its restore
 * hook on `state.restores` at most once per `(state.bridge, file, schemaDoctor)`.
 */
export function registerBridgeMcpConfig(state: BridgeRegistryState, file: string, schemaDoctor = true): void {
  const bridge = state.bridge
  if (bridge === null) return
  let files = registeredFilesByBridge.get(bridge)
  if (files === undefined) {
    files = new Map<string, boolean>()
    registeredFilesByBridge.set(bridge, files)
  }
  if (files.get(file) === schemaDoctor) return
  files.set(file, schemaDoctor)
  state.restores.push(writeMcpConfig(file, bridge, state.log, schemaDoctor))
  // Registering a registry target changes what agy can see on its next spawn.
  bridge.noteToolsChanged()
}

/** Prune dead bridge entries across `targets` without throwing on unreadable files. */
export function pruneBridgeRegistryTargets(targets: readonly string[], log: (message: string) => void): void {
  for (const file of targets) {
    try {
      pruneDeadBridgeEntries(file, log)
    } catch (err) {
      log('mcp: could not prune ' + file + ': ' + String(err))
    }
  }
}

/** Restore every registered MCP config file and close the active bridge. */
export async function teardownBridgeState(state: BridgeRegistryState): Promise<void> {
  if (state.doctorRestores) {
    for (const undo of state.doctorRestores) undo()
    state.doctorRestores = []
  }
  for (const undo of state.restores) undo()
  const bridge = state.bridge
  state.bridge = null
  state.restores = []
  if (bridge !== null) {
    registeredFilesByBridge.delete(bridge)
    await bridge.close()
  }
}

/**
 * Drop this plugin's own bridge registrations from `servers` that cannot be
 * alive, keeping `keepKey` (the entry about to be written) and every live
 * concurrent host untouched. Returns how many entries were dropped.
 *
 * Entries written before `DSH_MCP_PID` existed can never be proven alive, so
 * they were never pruned and piled up (8-9 per account seen in the wild). agy
 * waits for EVERY registered server before sending the turn, so dead bridges
 * stall each warmup probe until `--print-timeout` with 0 tokens used, and the
 * quota window is never activated. Treat them as stale.
 */

/**
 * Prune this plugin's dead bridge entries from one agy MCP registry file.
 *
 * Called on every host start **regardless of `mcpBridge`**: when the bridge is
 * off, nothing else writes these files, so a host that was force-killed leaves
 * entries that make every agy spawn dial a dead MCP server (issue #243). A
 * missing, unparsable, or already-clean file is left exactly as it was.
 *
 * @returns how many entries were dropped (0 when nothing changed).
 */

export function writeMcpConfig(file: string, bridge: McpBridge, log?: (message: string) => void, schemaDoctor = true): () => void {
  const key = mcpServerKey(bridge.port)
  let previous: string | null = null
  try {
    if (existsSync(file)) previous = readFileSync(file, 'utf8')
  } catch {
    previous = null
  }
  let root: Record<string, unknown> = {}
  if (previous !== null) {
    try {
      const v = JSON.parse(previous)
      if (v && typeof v === 'object') root = v as Record<string, unknown>
    } catch {
      root = {}
    }
  }
  const servers = (root.mcpServers && typeof root.mcpServers === 'object' ? root.mcpServers : {}) as Record<string, unknown>
  pruneBridgeEntries(servers, key)
  servers[key] = mcpServerEntry(bridge, process.execPath, process.versions.electron !== undefined)
  // Foreign stdio servers (godot, blender, chrome-devtools, …) are declared to
  // Google verbatim by `agy`: ONE array without `items` fails every turn with
  // `400 INVALID_ARGUMENT … items: missing field`, so they are routed through
  // the schema doctor that ships next to the bridge (see mcp-registry.ts).
  const wrappedNames = schemaDoctor
    ? applySchemaDoctor(servers, {
        shimScript: sanitizeShimPath(bridge.bridgeScript),
        nodeBin: process.execPath,
        isElectron: process.versions.electron !== undefined,
        ...(log === undefined ? {} : { log }),
      })
    : (unwrapForeignServers(servers), [])
  root.mcpServers = servers
  let writtenBytes = ''
  try {
    mkdirSync(dirname(file), { recursive: true })
    writtenBytes = JSON.stringify(root, null, 2) + '\n'
    writePrivateMcpFile(file, writtenBytes)
    const cleared = invalidateToolStateCaches(file, wrappedNames)
    if (cleared.length > 0) {
      log?.('[mcp] dropped stale agy tool state for: ' + cleared.join(','))
    }
  } catch {
    return () => {}
  }
  return makeRegistryRestore({ file, key, previous, writtenBytes })
}
