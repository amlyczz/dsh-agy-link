// ACP stand-in: keep descriptors after session/close, force resume through
// session/load, and make real HTTP discovery and tool calls from each session.
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'

const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n')
const sessions = new Map()
let seq = 0
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const reply = result => send({ id, result })
  const update = (sessionId, text) => send({ method: 'session/update', params: {
    sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  } })
  if (method === 'initialize') return reply({ protocolVersion: 1 })
  if (method === 'session/resume') return send({ id, error: { code: -32601, message: 'load instead' } })
  if (method === 'session/new' || method === 'session/load') {
    const sid = params.sessionId ?? 'sid-' + ++seq
    const server = params.mcpServers[0]
    const hash = createHash('sha256').update(JSON.stringify(server)).digest('hex')
    const same = !sessions.has(sid) || sessions.get(sid).hash === hash
    sessions.set(sid, { server, hash, same, method })
    if (method === 'session/load') update(sid, 'history')
    return reply({ sessionId: sid })
  }
  if (method !== 'session/prompt') return reply({})
  const { server, same, method: opened } = sessions.get(params.sessionId)
  const env = Object.fromEntries(server.env.map(e => [e.name, e.value]))
  const headers = { authorization: 'Bearer ' + env.DSH_MCP_TOKEN, 'x-dsh-route': env.DSH_MCP_ROUTE,
    'x-dsh-session': env.DSH_MCP_SESSION, 'x-dsh-server-key': server.name, 'content-type': 'application/json' }
  const tools = await (await fetch(env.DSH_MCP_URL + '/tools', { headers })).json()
  const names = tools.tools.map(tool => tool.dshName)
  const call = async dshName => (await fetch(env.DSH_MCP_URL + '/call', {
    method: 'POST', headers, body: JSON.stringify({ dshName, arguments: {} }),
  })).status
  const mine = env.DSH_MCP_SESSION
  const own = await call(mine)
  const denied = await call(mine === 'seat0' ? 'seat1' : 'seat0')
  const ambient = Boolean(process.env.DSH_MCP_ROUTE || process.env.DSH_MCP_SESSION)
  update(params.sessionId, [mine, names.join(','), own, denied, same, opened, ambient].join('/'))
  reply({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } })
})
