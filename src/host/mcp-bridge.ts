/**
 * [INPUT]: DSH tool steps, AGY capability probes, scope, and allowlist.
 * [OUTPUT]: Route-scoped tool discovery and authorized dispatch over loopback.
 * [POS]: Host transport for the reverse MCP bridge. See .spec/security-hardening.md.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { bridgeAllows, projectBridgeTools, INTERNAL_TOOL_NAMES, toolNameBudget } from '../common/bridge-tools.ts'
import type { PluginConfig } from '../common/types.ts'
export { toMcpName } from '../common/bridge-tools.ts'
import type { BridgeStep } from './bridge-steps.ts'
import { type BridgeExecutePayload } from './bridge-execute-payload.ts'
import { type BridgeReadyGate } from './bridge-ready.ts'
export { createBridgeReadyGate, DEFAULT_BRIDGE_READY_TIMEOUT_MS, type BridgeReadyGate } from './bridge-ready.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readJsonBody } from './read-json-body.ts'
import { AGY_MCP_EAGER_TOKEN_BUDGET, AGY_MCP_SAFE_TOKEN_BUDGET, prepareMcpTools, type McpToolReport } from './mcp-schema.ts'
import { hostToolSchemas, registryGap, resolveStepSchemas, type BridgeImageReader, type PtcStepSchemas, type PtcToolsServiceView } from './mcp-ptc.ts'
import { parseMcpEagerTools } from './mcp-toolbox.ts'
import { executeBridgeToolCall } from './mcp-bridge-dispatch.ts'
import { agyConfigHome, agyMcpConfigPath, applySchemaDoctor, BRIDGE_SERVER_KEY, fallbackMcpServerKey, invalidateToolStateCaches, makeRegistryRestore, matchesBridgeServerKey, mcpRegistryTargets, mcpServerKey, pruneBridgeToolStateCaches, sanitizeShimPath, syncStandaloneSchemaDoctor, writePrivateMcpFile } from './mcp-registry.ts'
export { agyConfigHome, agyMcpConfigPath, mcpRegistryTargets, mcpServerKey, pruneStaleBridgeToolStateCaches } from './mcp-registry.ts'
import { pruneBridgeEntries, pruneDeadBridgeEntries } from './mcp-registry-prune.ts'
import { createProcessRouteAliases, handleToolChangeRoute, ToolChangeHub, waitForToolChange } from './tool-change-hub.ts'
import {
  ASK_USER_QUESTION_TOOL_NAME,
  executeDshAskUserTool,
  projectMcpAskSchemas,
  type UserQuestionsServiceLike,
} from './user-questions-bridge.ts'

export { pruneDeadBridgeEntries } from './mcp-registry-prune.ts'
import { unwrapForeignServers } from './mcp-sanitize.ts'
import { homedir } from 'node:os'

const MCP_SERVER_KEY = BRIDGE_SERVER_KEY

function withToolMetadata(schema: PtcStepSchemas[number], definition: unknown): PtcStepSchemas[number] {
  // DSH normally omits bridge-only metadata from its model-facing schemas.
  if (definition === null || typeof definition !== 'object' || !('_meta' in definition)) return schema
  const meta = definition._meta
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return schema
  return { ...schema, _meta: { ...meta, ...schema._meta } }
}

/** Minimal structural view of the DSH tool registry we need. */
export interface ToolsServiceLike extends PtcToolsServiceView {
  get?(name: string, scope?: unknown): unknown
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
  noteToolsChanged(route?: string): void
  /** Current global change counter (tests/diagnostics). */
  toolsEpoch(): number
  /** Latest eager/lazy/pruned split reported to the model-facing catalog. */
  toolReport?(): McpToolReport | null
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

interface McpBridgeOptions {
  bridgeScript: string
  tools: () => ToolsServiceLike | undefined; readImage?: BridgeImageReader
  allowlist: () => string
  scope?: () => PluginConfig['mcpBridgeScope']
  alwaysLoadMaxBytes?: () => number
  eagerTools?: () => string
  lazyMcpTools?: () => boolean | Promise<boolean>
  /** Map the spawning DSH session id to the agent the call runs on behalf of. */
  resolveAgent?: (sessionId: string) => unknown | Promise<unknown>
  resolveStep?: (token: string) => BridgeStep | undefined
  /** Direct DSH `ctx.userQuestions` service so MCP `ask_user_question` blocks cleanly without 120s timed pending. */
  userQuestions?: () => UserQuestionsServiceLike | undefined
  askQuestionBridge?: () => boolean
  onInteractiveWait?: (sessionId: string, active: boolean) => void
  log?: (msg: string) => void
  /** Max buffered request-body bytes (tests use a small value). */
  maxBodyBytes?: number
  /**
   * How long `/call` may wait for a step to rebind when a parallel sibling call
   * lands in DSH 0.2.2's `toolSet.dispose()` window (issue #291).
   */
  callRebindWaitMs?: number
  /** Bounded backoff delays (ms) when retrying `PTC_RUNTIME_CONFLICT` (issue #303). */
  ptcConflictRetryDelaysMs?: readonly number[]
}

function canDirectAsk(opts: McpBridgeOptions): boolean {
  return (opts.askQuestionBridge ? opts.askQuestionBridge() : true) && opts.userQuestions?.() !== undefined
}

async function resolveSessionAgent(
  req: IncomingMessage,
  resolveAgent: McpBridgeOptions['resolveAgent'],
): Promise<unknown> {
  const sessionHeader = String(req.headers['x-dsh-session'] ?? '')
  const resolveSession = async (id: string): Promise<unknown> =>
    id === '' ? undefined : await Promise.resolve(resolveAgent?.(id))
  const agent = await resolveSession(sessionHeader)
  if (agent === undefined && sessionHeader !== '' && !sessionHeader.startsWith('session-')) {
    return await resolveSession('session-' + sessionHeader)
  }
  return agent
}

// Keep the request's original ceiling and apply live restrictions at every
// dispatch, including reads of a legacy program's filtered toolSet.
function requestPolicy(opts: McpBridgeOptions): (name: string) => boolean {
  let scope = opts.scope?.() ?? 'all'
  let allowlist = opts.allowlist()
  const initial = bridgeAllows(scope, allowlist)
  let current = initial
  return name => {
    const nextScope = opts.scope?.() ?? 'all'
    const nextList = opts.allowlist()
    if (scope !== nextScope || allowlist !== nextList) {
      scope = nextScope
      allowlist = nextList
      current = bridgeAllows(scope, allowlist)
    }
    return initial(name) && current(name)
  }
}

async function respondWithTools(
  req: IncomingMessage,
  res: ServerResponse,
  opts: McpBridgeOptions,
  route: { resolveBoundStep: () => BridgeStep | undefined; rawRoute: string; toolChanges: ToolChangeHub; publishReport: (report: McpToolReport) => void },
  port: number,
  log: ((message: string) => void) | undefined,
): Promise<void> {
  const { resolveBoundStep, rawRoute, toolChanges, publishReport } = route
  let step = resolveBoundStep()
  let noStep = !!opts.resolveStep && !step
  const svc = opts.tools()
  if (!svc) {
    sendJson(res, 503, { error: 'tools service unavailable' })
    return
  }
  const sessionAgent = opts.resolveStep ? undefined : await resolveSessionAgent(req, opts.resolveAgent)
  const requestedKey = req.headers['x-dsh-server-key']
  const serverKey = typeof requestedKey === 'string' && matchesBridgeServerKey(requestedKey, port) ? requestedKey : fallbackMcpServerKey(port)
  const listRawTools = () => {
    const baseSchemas = step ? resolveStepSchemas(step, svc) : (noStep ? [] : hostToolSchemas(svc, sessionAgent))
    const definitions = step?.toolSet.view(step.agent)
    const schemas = projectMcpAskSchemas(baseSchemas.map(schema => withToolMetadata(schema,
      definitions ? definitions.get(schema.name) : svc.get?.(schema.name, sessionAgent),
    )), canDirectAsk(opts), !noStep)
    const allows = bridgeAllows(opts.scope?.() ?? 'all', opts.allowlist())
    return projectBridgeTools(schemas, name => allows(name) && (name !== 'run_code' || !!step), toolNameBudget(serverKey)).map(({ name, tool }) => ({
      name,
      dshName: tool.name,
      description: tool.description,
      inputSchema: { type: 'object', ...tool.parameters },
      ...('_meta' in tool && tool._meta ? { _meta: tool._meta } : {}),
    }))
  }
  let rawTools = listRawTools()
  let lazyMcpTools = true
  if (rawTools.length > 0) {
    const epoch = toolChanges.current(rawRoute)
    lazyMcpTools = await Promise.resolve().then(() => opts.lazyMcpTools?.() ?? true).catch(() => false)
    // A step or the allowlist can change while the version probe is pending.
    const currentStep = resolveBoundStep()
    if (svc.getAll || currentStep !== step || toolChanges.current(rawRoute) !== epoch) {
      step = currentStep
      noStep = !!opts.resolveStep && !step
      rawTools = listRawTools()
    }
  }
  let tools
  try {
    const tokenBudget = lazyMcpTools ? AGY_MCP_EAGER_TOKEN_BUDGET : AGY_MCP_SAFE_TOKEN_BUDGET
    const eagerTools = [...parseMcpEagerTools(opts.eagerTools?.())]
    tools = prepareMcpTools(rawTools, tokenBudget, opts.alwaysLoadMaxBytes?.() ?? 0, log, lazyMcpTools, eagerTools, publishReport)
  } catch (err) {
    const budget = err as { code?: string; tokens?: number; limit?: number; tools?: number }
    if (budget?.code !== 'AGY_MCP_BUDGET_EXCEEDED') throw err
    sendJson(res, 503, { error: budget.code, tokens: budget.tokens, limit: budget.limit, tools: budget.tools })
    return
  }
  // An empty list with no step binding is a capability state, not "every
  // tool was filtered": say so, so a client can tell the two apart
  // (issue #257). Carry the current epoch so `bridge.mjs` can park on
  // `/tools/wait` without racing a concurrent rebind. MCP clients ignore
  // unknown fields.
  sendJson(res, 200, { tools, epoch: toolChanges.current(rawRoute), ...(noStep ? { reason: 'no-step-binding' } : {}) })
}

/**
 * Start the loopback endpoint. Resolves once listening. The tools service
 * may arrive later (optional service): pass a thunk.
 */
export function startMcpBridge(opts: McpBridgeOptions): Promise<McpBridge> {
  const token = randomBytes(24).toString('hex')
  const toolChanges = new ToolChangeHub()
  let lastToolReport: McpToolReport | null = null
  let lastToolLog = ''
  const toolLog = (message: string): void => { if (message === lastToolLog) return; lastToolLog = message; opts.log?.(message) }
  const routeAliases = createProcessRouteAliases(route => toolChanges.noteChanged(route))
  const noteToolsChanged = (route?: string): void => {
    if (!route) {
      toolChanges.noteChanged()
      return
    }
    for (const target of routeAliases.targetsFor(route)) toolChanges.noteChanged(target)
  }
  const bindProcessRoute = (alias: string, route: string) => {
    if (!alias.startsWith('acp:')) return routeAliases.bind(alias, route)
    const owner = opts.resolveStep?.(route)
    return routeAliases.bind(alias, route, () => !!owner && opts.resolveStep?.(route) === owner)
  }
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
      const grant = rawRoute.startsWith('acp:') ? routeAliases.capture(rawRoute) : undefined
      if (grant && !opts.resolveStep) return sendJson(res, 403, { error: 'ACP step unavailable' })
      let requestedName: string | undefined
      const resolveBoundStep = () => {
        const route = grant ? grant() : routeAliases.resolve(rawRoute)
        const step = route && opts.resolveStep?.(route)
        if (!step) return undefined
        const svc = opts.tools()
        return svc && registryGap(step, svc, requestedName) ? undefined : step
      }
      if ((req.method === 'GET' || req.method === 'POST') && (url === '/tools' || url === '/mcp/tools')) {
        const addr = server.address()
        const port = typeof addr === 'object' && addr !== null ? addr.port : 0
        return respondWithTools(req, res, opts, { resolveBoundStep, rawRoute, toolChanges, publishReport: report => { lastToolReport = report } }, port, toolLog)
      }
      if (req.method === 'POST' && (url === '/call' || url === '/mcp/call')) {
        const allows = requestPolicy(opts)
        let step = resolveBoundStep()
        const originalAgent = step?.agent
        let noStep = !!opts.resolveStep && !step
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
        requestedName = typeof parsed.dshName === 'string' ? parsed.dshName : ''
        // Only legacy routes may wait across a step/end gap (#291).
        if (grant && !step) return sendJson(res, 403, { error: 'inactive ACP session route' })
        if (opts.resolveStep) {
          // Re-resolve AFTER the body: a large payload lets a sibling cut the span (issue #297).
          step = resolveBoundStep()
          if (!step && !grant) {
            await waitForToolChange(toolChanges, res, opts.callRebindWaitMs ?? 1_500, rawRoute)
            step = resolveBoundStep()
          }
          noStep = !step
        }
        const svc = opts.tools()
        if (!svc) {
          sendJson(res, 503, { error: 'tools service unavailable' })
          return
        }
        const dshName = requestedName
        if (dshName === '' || INTERNAL_TOOL_NAMES.has(dshName) || (dshName === 'run_code' && !step)) {
          sendJson(res, 400, { error: 'bad tool name' })
          return;
        }
        const directAsk = dshName === ASK_USER_QUESTION_TOOL_NAME && canDirectAsk(opts) ? opts.userQuestions?.() : undefined
        const stepSchemas = step ? resolveStepSchemas(step, svc) : []
        if (noStep || (originalAgent && originalAgent !== step?.agent) || (step && directAsk === undefined && !stepSchemas.some(tool => tool.name === dshName))) {
          sendJson(res, 403, { error: 'tool unavailable for this session step' })
          return
        }
        const callId = 'agy-mcp-' + randomUUID()
        // Audit the tool, caller and outcome. Arguments can contain file contents or secrets.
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
          const agent = step?.agent ?? await resolveSessionAgent(req, opts.resolveAgent)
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
          const isPtc = !step && hostToolSchemas(svc, agent).some((tool) => tool.name === 'run_code')
          if (directAsk !== undefined) {
            if (!allows(dshName)) return sendJson(res, 403, { error: 'tool not allowed' })
            const execSignal = step ? AbortSignal.any([controller.signal, step.signal]) : controller.signal
            const agentSessionId = (step?.agent as { session?: { id?: unknown } } | undefined)?.session?.id
            const waitSessionId = String(req.headers['x-dsh-session'] ?? '') || (typeof agentSessionId === 'string' ? agentSessionId : '')
            opts.onInteractiveWait?.(waitSessionId, true)
            try {
              const askRes = await executeDshAskUserTool(directAsk, agent, parsed.arguments ?? {}, execSignal)
              audit('ok direct-userQuestions caller=' + (agent === undefined ? 'none' : 'agent'))
              sendJson(res, 200, { ok: true, text: JSON.stringify(askRes) })
            } finally {
              opts.onInteractiveWait?.(waitSessionId, false)
            }
            return
          }
          const out = await executeBridgeToolCall({
            svc,
            dshName,
            args: parsed.arguments ?? {},
            callId,
            initialStep: step,
            agent,
            isPtc,
            allows,
            res,
            clientSignal: controller.signal,
            toolChanges,
            route: rawRoute,
            ...(opts.resolveStep ? { resolveBoundStep } : {}),
            callRebindWaitMs: grant ? 0 : opts.callRebindWaitMs ?? 1_500,
            ...(opts.ptcConflictRetryDelaysMs ? { ptcConflictRetryDelaysMs: opts.ptcConflictRetryDelaysMs } : {}),
            audit, ...(opts.readImage ? { readImage: opts.readImage } : {}),
          })
          sendJson(res, out.status, out.body)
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
        toolReport: () => lastToolReport,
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
      DSH_MCP_SERVER_KEY: mcpServerKey(bridge.port),
      ...(isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
  }
}

/** ACP uses a list of environment variables instead of the registry's env object. */
export function acpMcpServer(bridge: McpBridge, route: string, serverKey = mcpServerKey(bridge.port)) {
  const { command, args, env } = mcpServerEntry(bridge, process.execPath, process.versions.electron !== undefined)
  return {
    name: serverKey,
    command,
    args,
    env: Object.entries({ ...env, DSH_MCP_ROUTE: route, DSH_MCP_SERVER_KEY: serverKey }).map(([name, value]) => ({ name, value })),
  }
}

export interface BridgeRegistryState {
  bridge: McpBridge | null
  /** In-flight startup readiness gate (leak-free Set of waiters). */
  ready?: BridgeReadyGate | null
  restores: Array<() => void>
  /** ACP sessions create descriptor caches without writing registry files. */
  acpToolCacheFiles?: Set<string>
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
  const acpToolCacheFiles = state.acpToolCacheFiles
  delete state.acpToolCacheFiles
  state.bridge = null
  state.ready?.settle()
  state.ready = null
  state.restores = []
  if (bridge !== null) {
    const registeredFiles = registeredFilesByBridge.get(bridge)
    registeredFilesByBridge.delete(bridge)
    await bridge.close()
    pruneBridgeToolStateCaches([...(registeredFiles?.keys() ?? []), ...(acpToolCacheFiles ?? [])], bridge.port, state.log)
  }
}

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
