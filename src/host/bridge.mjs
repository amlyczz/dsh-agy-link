#!/usr/bin/env node
// dsh-agy-link MCP bridge script: a minimal stdio MCP server with zero
// dependencies. agy launches it from its MCP registry; it forwards
// tools/list and tools/call to the plugin loopback endpoint whose URL and
// token arrive via env. DSH_MCP_ROUTE binds requests to a live DSH model step.
// Protocol: newline-delimited JSON-RPC 2.0.
import { request as httpRequest } from 'node:http'
import process from 'node:process'
import { createInterface } from 'node:readline'

const URL_BASE = process.env.DSH_MCP_URL || ''
const TOKEN = process.env.DSH_MCP_TOKEN || ''
const SESSION = process.env.DSH_MCP_SESSION || ''
const ROUTE = process.env.DSH_MCP_ROUTE || ''
const PROTOCOL = '2024-11-05'

function post(path, body) {
  return new Promise((resolve, reject) => {
    if (URL_BASE === '' || TOKEN === '') {
      reject(new Error('bridge not configured (missing DSH_MCP_URL/DSH_MCP_TOKEN)'))
      return;
    }
    const data = JSON.stringify(body)
    const u = new URL(URL_BASE)
    const req = httpRequest({
      hostname: u.hostname,
      port: u.port || 80,
      method: 'POST',
      path,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: 'Bearer ' + TOKEN,
        ...(SESSION === '' ? {} : { 'X-DSH-Session': SESSION }),
        ...(ROUTE === '' ? {} : { 'X-DSH-Route': ROUTE }),
      },
      timeout: 600000,
    });
    req.on('response', (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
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
    });
    req.on('timeout', () => req.destroy(new Error('bridge request timed out')))
    req.on('error', reject)
    req.end(data)
  })
}

function formatHttpError(res) {
  if (res.body !== null && res.body !== undefined && typeof res.body === 'object') {
    return JSON.stringify(res.body)
  }
  const text = typeof res.raw === 'string' && res.raw.trim() !== '' ? res.raw.trim() : '<empty response>'
  return 'HTTP ' + String(res.status) + ': ' + text
}

async function listTools() {
  const res = await post('/tools', {})
  if (res.status !== 200) throw new Error('bridge /tools failed: ' + formatHttpError(res))
  if (!res.body || typeof res.body !== 'object' || !Array.isArray(res.body.tools)) {
    throw new Error('bridge /tools returned invalid JSON payload: ' + formatHttpError(res))
  }
  return res.body.tools.map((t) => ({
    name: t.name,
    description: t.description || t.dshName,
    inputSchema: t.inputSchema || { type: 'object' },
    ...(t._meta ? { _meta: t._meta } : {}),
    _dshName: t.dshName,
  }))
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
let bridgeStopped = false

async function watchTools() {
  while (!bridgeStopped) {
    try {
      const res = await post('/tools/wait?epoch=' + toolsEpoch, {})
      if (bridgeStopped) break
      if (res.status === 200 && res.body && typeof res.body.epoch === 'number') {
        const next = res.body.epoch
        if (toolsEpoch !== -1 && next !== toolsEpoch) {
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
        }
        toolsEpoch = next
        continue
      }
    } catch {
      // Host restarting or shutting down; retry after a bounded pause.
    }
    if (bridgeStopped) break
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
    const tools = await listTools()
    send({ jsonrpc: '2.0', id, result: { tools: tools.map(({ _dshName, ...t }) => t) } })
    return;
  }
  if (method === 'tools/call') {
    const name = params && params.name
    const args = (params && params.arguments) || {}
    const tools = await listTools()
    const hit = tools.find(t => t.name === name)
    if (!hit) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown tool: ' + name } })
      return;
    }
    try {
      const res = await post('/call', { dshName: hit._dshName, arguments: args })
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
process.stdin.on('end', () => {
  bridgeStopped = true
  process.exit(0)
})
