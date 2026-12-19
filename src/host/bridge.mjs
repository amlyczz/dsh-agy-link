#!/usr/bin/env node
// dsh-agy-link bridge script (zero dependencies):
// 1. Default stdio MCP server (`tools/list`, `tools/call`, `tools/list_changed`).
// 2. `--hook-ask-question` synchronous `PostToolUse` hook for CLI `-p` runs.
import { request as httpRequest } from 'node:http'
import process from 'node:process'
import { createInterface } from 'node:readline'

// Leave room for an 8 MiB native image encoded in both the content and
// the legacy text fallback in the host's /call envelope.
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

function httpPostJson({ baseUrl, token, session, route, serverKey = '', path, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (baseUrl === '' || token === '') {
      reject(new Error('bridge not configured (missing URL/TOKEN)'))
      return
    }
    const data = JSON.stringify(body)
    const u = new URL(baseUrl)
    const req = httpRequest({
      hostname: u.hostname,
      port: u.port || 80,
      method: 'POST',
      path,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: 'Bearer ' + token,
        ...(session === '' ? {} : { 'X-DSH-Session': session }),
        ...(route === '' ? {} : { 'X-DSH-Route': route }),
        ...(serverKey === '' ? {} : { 'X-DSH-Server-Key': serverKey }),
      },
      ...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    })
    if (timeoutMs === 0) req.setTimeout(0)
    req.on('response', (res) => {
      const chunks = []
      let received = 0
      res.once('error', reject)
      res.once('aborted', () => reject(new Error('bridge response aborted')))
      res.on('data', (chunk) => {
        received += chunk.length
        if (received > MAX_RESPONSE_BYTES) {
          reject(new Error('bridge response exceeds 32 MiB'))
          res.destroy()
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        if (raw.trim() === '') {
          resolve({ status: res.statusCode, body: null, raw })
          return
        }
        try {
          resolve({ status: res.statusCode, body: JSON.parse(raw), raw })
        } catch {
          resolve({ status: res.statusCode, body: null, raw })
        }
      })
    })
    if (timeoutMs > 0) {
      req.on('timeout', () => req.destroy(new Error('bridge request timed out')))
    }
    req.on('error', reject)
    req.end(data)
  })
}

function readArgFlag(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? String(process.argv[idx + 1] || '') : ''
}

async function runAskQuestionHook() {
  const askUrl = process.env.DSH_AGY_ASK_URL || ''
  const askToken = process.env.DSH_AGY_ASK_TOKEN || ''
  const askSession = process.env.DSH_AGY_ASK_SESSION || process.env.DSH_MCP_SESSION || ''
  if (askUrl === '' || askToken === '') {
    process.stdout.write('{}\n')
    return
  }
  const expectedPort = readArgFlag('--port')
  if (expectedPort !== '') {
    try {
      if (String(new URL(askUrl).port || '80') !== expectedPort) {
        process.stdout.write('{}\n')
        return
      }
    } catch {
      process.stdout.write('{}\n')
      return
    }
  }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') {
    process.stdout.write('{}\n')
    return
  }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    process.stdout.write('{}\n')
    return
  }
  const toolCall = payload && typeof payload === 'object' ? payload.toolCall : null
  if (!toolCall || toolCall.name !== 'ask_question') {
    process.stdout.write('{}\n')
    return
  }
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {}
  try {
    const res = await httpPostJson({
      baseUrl: askUrl,
      token: askToken,
      session: askSession,
      route: '',
      path: '/ask-question',
      body: {
        questions: args.questions ?? args.Questions,
        args,
        conversationId: payload.conversationId,
        rootConversationId: payload.rootConversationId,
        stepIdx: payload.stepIdx,
      },
      timeoutMs: 0,
    })
    if (res.status === 200 && res.body && res.body.ok === true && typeof res.body.overwriteResult === 'string') {
      process.stdout.write(JSON.stringify({ overwriteResult: res.body.overwriteResult }) + '\n')
      return
    }
  } catch {
    // Fall back cleanly to agy's default result if the host closed mid-turn.
  }
  process.stdout.write('{}\n')
}

if (process.argv.includes('--hook-ask-question')) {
  void runAskQuestionHook()
} else {
const URL_BASE = process.env.DSH_MCP_URL || ''
const TOKEN = process.env.DSH_MCP_TOKEN || ''
const SESSION = process.env.DSH_MCP_SESSION || ''
const ROUTE = process.env.DSH_MCP_ROUTE || ''
const SERVER_KEY = process.env.DSH_MCP_SERVER_KEY || ''
const PROTOCOL = '2024-11-05'
const STEP_WAIT_MS = (() => {
  const raw = Number(process.env.DSH_MCP_STEP_WAIT_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 1_500
})()

function post(path, body, signal, timeoutMs = 600000) {
  if (URL_BASE === '' || TOKEN === '') {
    return Promise.reject(new Error('bridge not configured (missing DSH_MCP_URL/DSH_MCP_TOKEN)'))
  }
  return httpPostJson({ baseUrl: URL_BASE, token: TOKEN, session: SESSION, route: ROUTE, serverKey: SERVER_KEY, path, body, timeoutMs, signal })
}

function formatHttpError(res) {
  if (res.body !== null && res.body !== undefined && typeof res.body === 'object') {
    return JSON.stringify(res.body)
  }
  const text = typeof res.raw === 'string' && res.raw.trim() !== '' ? res.raw.trim() : '<empty response>'
  return 'HTTP ' + String(res.status) + ': ' + text
}

async function fetchTools(signal) {
  const res = await post('/tools', {}, signal)
  if (res.status !== 200) throw new Error('bridge /tools failed: ' + formatHttpError(res))
  if (!res.body || typeof res.body !== 'object' || !Array.isArray(res.body.tools)) {
    throw new Error('bridge /tools returned invalid JSON payload: ' + formatHttpError(res))
  }
  const tools = res.body.tools.map((t) => ({
    name: t.name,
    description: t.description || t.dshName,
    inputSchema: t.inputSchema || { type: 'object' },
    ...(t._meta ? { _meta: t._meta } : {}),
    _dshName: t.dshName,
  }))
  const reason = typeof res.body.reason === 'string' ? res.body.reason : ''
  const epoch = typeof res.body.epoch === 'number' ? res.body.epoch : undefined
  return { tools, reason, epoch }
}

async function listTools() {
  return (await fetchTools()).tools
}

function findToolForCall(tools, name) {
  return tools.find(t => t.name === name)
    ?? tools.find(t => t._dshName === name)
}

async function resolveToolForCall(name) {
  let res = await fetchTools()
  let hit = findToolForCall(res.tools, name)
  if (hit || res.reason !== 'no-step-binding' || ROUTE === '' || STEP_WAIT_MS <= 0) {
    return { hit, reason: res.reason }
  }
  const deadline = Date.now() + STEP_WAIT_MS
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const waitEpoch = res.epoch !== undefined ? res.epoch : (toolsEpoch >= 0 ? toolsEpoch : 0)
    let waited
    try {
      waited = await post('/tools/wait?epoch=' + waitEpoch + '&timeoutMs=' + remaining, {})
    } catch {
      break
    }
    const nextEpoch = waited.status === 200 && waited.body && typeof waited.body.epoch === 'number'
      ? waited.body.epoch
      : waitEpoch
    res = await fetchTools()
    hit = findToolForCall(res.tools, name)
    if (hit || res.reason !== 'no-step-binding') return { hit, reason: res.reason }
    if (nextEpoch === waitEpoch) break
  }
  return { hit: undefined, reason: res.reason }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

// MCP `notifications/tools/list_changed` (issue #257).
//
// `initialize` advertises `tools.listChanged: true`, but the tool set is
// computed per DSH model step. Without this loop agy keeps the snapshot it saw
// at connect time and never discovers tools that appear later. The host parks
// `/tools/wait` until its epoch advances, so this is event-driven (no polling
// while nothing changes), and only the epoch change is forwarded.
let toolsEpoch = -1
let watchingTools = false
const toolWatch = new AbortController()
let lastToolsKey = null
let sawUnboundTools = false

function publicTools(tools) {
  return tools.map(({ _dshName, ...t }) => t)
}

async function reconcileTools(epoch, announceChange) {
  const snapshot = await fetchTools(toolWatch.signal)
  if (toolWatch.signal.aborted || (snapshot.epoch !== undefined && snapshot.epoch < toolsEpoch)) return
  toolsEpoch = Math.max(toolsEpoch, snapshot.epoch ?? epoch)
  if (snapshot.reason === 'no-step-binding' || (sawUnboundTools && snapshot.tools.length === 0)) return
  const nextKey = JSON.stringify(publicTools(snapshot.tools))
  const changed = sawUnboundTools
    || (announceChange && (ROUTE === '' || nextKey !== lastToolsKey))
  sawUnboundTools = false
  lastToolsKey = nextKey
  if (changed) send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
}

async function watchTools() {
  while (!toolWatch.signal.aborted) {
    try {
      const res = await post('/tools/wait?epoch=' + toolsEpoch, {}, toolWatch.signal)
      if (toolWatch.signal.aborted) break
      if (res.status === 200 && res.body && typeof res.body.epoch === 'number') {
        const next = res.body.epoch
        const changed = toolsEpoch !== -1 && next > toolsEpoch
        if (changed || sawUnboundTools || lastToolsKey === null) await reconcileTools(next, changed)
        else toolsEpoch = Math.max(toolsEpoch, next)
        continue
      }
    } catch {
      // Host restarting or shutting down; retry after a bounded pause.
    }
    if (toolWatch.signal.aborted) break
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2_000)
      t.unref?.()
    })
  }
}

async function handle(id, method, params) {
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'dsh-agy-link-bridge', version: '0.3.0' } } })
    if (!watchingTools) {
      watchingTools = true
      void watchTools()
    }
    return;
  }
  if (method.startsWith('notifications/')) return;
  if (method === 'tools/list') {
    const res = await fetchTools()
    const pub = publicTools(res.tools)
    sawUnboundTools = res.reason === 'no-step-binding'
    if (toolsEpoch === -1 && res.epoch !== undefined) toolsEpoch = res.epoch
    if (!sawUnboundTools) lastToolsKey = JSON.stringify(pub)
    send({ jsonrpc: '2.0', id, result: { tools: pub } })
    // The watcher may have observed the bind before this empty reply arrived.
    // Recheck without waiting for another epoch or the long poll to time out.
    if (sawUnboundTools) void reconcileTools(toolsEpoch, false).catch(() => {})
    return;
  }
  if (method === 'tools/call') {
    const name = params && params.name
    const args = (params && params.arguments) || {}
    const { hit, reason } = await resolveToolForCall(name)
    if (!hit) {
      const suffix = reason !== '' ? ' (' + reason + ')' : ''
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown tool: ' + name + suffix } })
      return;
    }
    try {
      const callTimeoutMs = hit._dshName === 'ask_user_question' ? 0 : 600000
      const res = await post('/call', { dshName: hit._dshName, arguments: args }, undefined, callTimeoutMs)
      if (res.status !== 200 || !res.body || typeof res.body !== 'object' || res.body.ok !== true) {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: ' + formatHttpError(res) }], isError: true } })
        return;
      }
      const content = Array.isArray(res.body.content) && res.body.content.length > 0
        ? res.body.content
        : [{ type: 'text', text: res.body.text || '' }]
      send({ jsonrpc: '2.0', id, result: { content } })
    } catch (e) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: ' + String(e) }], isError: true } })
    }
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } })
}

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  const text = line.trim()
  if (text === '') return
  let msg;
  try {
    msg = JSON.parse(text)
  } catch {
    return;
  }
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return
  if (msg.id === undefined) {
  void handle(null, msg.method, msg.params).catch(() => {})
    return;
  }
  void handle(msg.id, msg.method, msg.params).catch((e) => {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e) } })
  })
})
// Stop the unsolicited catalog watch at EOF. Leave the sockets for admitted
// requests and pending stdout writes open so Node can exit after draining them.
rl.on('close', () => toolWatch.abort())
}
