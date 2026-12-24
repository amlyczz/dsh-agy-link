// Standalone stdio MCP "schema doctor": a transparent JSON-RPC proxy that
// repairs `tools/list` results on their way from a third-party MCP server to
// `agy` (and therefore to Google's GenerateContent validator).
//
// `agy` hands every registered MCP tool's JSON Schema to Gemini unchanged. A
// single `{"type":"array"}` without `items` makes Google reject the WHOLE
// request — `400 INVALID_ARGUMENT … properties[vertices].items: missing field`
// — which surfaced as a turn that could never complete, no matter how often it
// was retried (godot-mcp 3.1.0 ships 12 such tools).
//
// The host registers each foreign server as
//   command: <node>  args: [this file]  env: { DSH_AGY_MCP_TARGET: <original> }
// so this process can start the real server and stay invisible otherwise.
// Everything except `tools/list` responses is forwarded byte for byte.
import { spawn, type ChildProcess } from 'node:child_process'
import { SANITIZE_SERVER_ENV, SANITIZE_TARGET_ENV, sanitizeTools, unwrapServerSpec } from './mcp-sanitize.ts'

/** Strip wrapper-only keys before the real server inherits the environment. */
function childEnv(extra: Record<string, unknown> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (typeof v === 'string') env[k] = v
    else if (typeof v === 'number' || typeof v === 'boolean') env[k] = String(v)
  }
  delete env[SANITIZE_TARGET_ENV]
  delete env[SANITIZE_SERVER_ENV]
  // `ELECTRON_RUN_AS_NODE` was set so that OUR launcher (the Electron binary)
  // behaves as Node. A child that happens to be Electron must not inherit it.
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function log(message: string): void {
  try {
    process.stderr.write('[dsh-mcp-sanitize] ' + message + '\n')
  } catch {
    /* a broken stderr must not break the proxy */
  }
}

const spec = unwrapServerSpec({ env: { [SANITIZE_TARGET_ENV]: process.env[SANITIZE_TARGET_ENV] } })
if (spec === null) {
  log('missing ' + SANITIZE_TARGET_ENV + ': nothing to proxy')
  process.exit(2)
}

const isWin = process.platform === 'win32'
const isWinCmd = isWin && /\.(cmd|bat)$/i.test(spec.command)
let child: ChildProcess
try {
  child = spawn(spec.command, Array.isArray(spec.args) ? (spec.args as string[]) : [], {
    env: childEnv(spec.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    // `.cmd`/`.bat` launchers (npx.cmd and friends) need the shell on Windows.
    shell: isWinCmd,
    // Isolate POSIX children in their own process group so EOF/SIGTERM can reap
    // nested uvx/npx/python servers instead of leaving orphans behind.
    detached: !isWin,
    windowsHide: true,
  })
} catch (err) {
  log('failed to start ' + spec.command + ': ' + (err instanceof Error ? err.message : String(err)))
  process.exit(1)
}

let childExited = false
let shuttingDown = false
let graceTimer: ReturnType<typeof setTimeout> | null = null
let killTimer: ReturnType<typeof setTimeout> | null = null

function clearShutdownTimers(): void {
  if (graceTimer !== null) {
    clearTimeout(graceTimer)
    graceTimer = null
  }
  if (killTimer !== null) {
    clearTimeout(killTimer)
    killTimer = null
  }
}

function terminateChildTree(sig: 'SIGTERM' | 'SIGKILL'): void {
  if (childExited || child.pid === undefined) return
  if (isWin) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => {
        /* fallback below handles missing taskkill */
      })
      return
    } catch (err) {
      // fall through to direct child.kill when taskkill cannot be spawned
      log('taskkill unavailable: ' + (err instanceof Error ? err.message : String(err)))
    }
  } else {
    try {
      process.kill(-child.pid, sig)
      return
    } catch (err) {
      // fall through if process group already exited or is unavailable
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return
    }
  }
  try {
    child.kill(sig)
  } catch {
    /* child already gone */
  }
}

function beginShutdown(reason: 'SIGINT' | 'SIGTERM' | 'EOF'): void {
  if (shuttingDown || childExited) return
  shuttingDown = true
  endChildStdin()
  const rawGrace = Number(process.env.DSH_MCP_SANITIZE_EOF_GRACE_MS)
  const eofGraceMs = Number.isFinite(rawGrace) && rawGrace > 0 ? rawGrace : 1_000
  const armForceKill = (): void => {
    terminateChildTree('SIGTERM')
    killTimer = setTimeout(() => {
      if (!childExited) terminateChildTree('SIGKILL')
      process.exit(0)
    }, 1_000)
    killTimer.unref?.()
  }
  if (reason === 'EOF') {
    graceTimer = setTimeout(() => {
      if (!childExited) armForceKill()
    }, eofGraceMs)
    graceTimer.unref?.()
  } else {
    armForceKill()
  }
}

child.stdin?.on('error', () => {
  /* child exited early; avoid uncaught EPIPE */
})
child.on('error', (err) => {
  childExited = true
  clearShutdownTimers()
  log('child error: ' + err.message)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  childExited = true
  clearShutdownTimers()
  if (signal !== null && signal !== undefined) {
    log('child exited on signal ' + signal)
    process.exit(0)
  }
  // A child reaped by our own EOF/shutdown path (taskkill on Windows returns
  // exit code 1) is expected, not a shim failure; keep the shim's exit clean.
  if (shuttingDown) process.exit(0)
  process.exit(typeof code === 'number' ? code : 0)
})

// stderr is diagnostics for agy's log: pass it through untouched.
child.stderr?.on('data', (chunk: Buffer | string) => {
  try {
    process.stderr.write(chunk)
  } catch {
    /* ignore */
  }
})

const serverName = process.env[SANITIZE_SERVER_ENV]?.trim() || undefined
const aliasToOriginal = new Map<string, string>()

function writeChild(text: string): void {
  if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
    child.stdin.write(text)
  }
}

function forwardInbound(line: string): void {
  const trimmed = line.replace(/\r$/, '')
  if (trimmed === '' || aliasToOriginal.size === 0) {
    writeChild(line + '\n')
    return
  }
  try {
    const msg = JSON.parse(trimmed) as Record<string, unknown>
    if (msg.method === 'tools/call' && msg.params && typeof msg.params === 'object') {
      const params = msg.params as Record<string, unknown>
      const orig = typeof params.name === 'string' ? aliasToOriginal.get(params.name) : undefined
      if (orig) {
        writeChild(JSON.stringify({ ...msg, params: { ...params, name: orig } }) + '\n')
        return
      }
    }
  } catch {
    // pass non-JSON through untouched
  }
  writeChild(line + '\n')
}

let inboundPending = ''
process.stdin.on('data', (chunk: Buffer | string) => {
  inboundPending += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  let nl: number
  while ((nl = inboundPending.indexOf('\n')) >= 0) {
    const line = inboundPending.slice(0, nl)
    inboundPending = inboundPending.slice(nl + 1)
    forwardInbound(line)
  }
})
function endChildStdin(): void {
  try {
    child.stdin?.end()
  } catch (err) {
    if (err instanceof Error && err.message === 'EPIPE') return
  }
}

process.stdin.on('end', () => {
  if (inboundPending !== '') {
    const line = inboundPending
    inboundPending = ''
    forwardInbound(line)
  }
  beginShutdown('EOF')
})
process.stdin.on('error', () => {
  beginShutdown('EOF')
})

let repairedReports = 0
let pending = ''
child.stdout?.on('data', (chunk: Buffer | string) => {
  pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  let nl: number
  while ((nl = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, nl)
    pending = pending.slice(nl + 1)
    forward(line)
  }
})
child.stdout?.on('end', () => {
  if (pending !== '') {
    const line = pending
    pending = ''
    forward(line)
  }
})

function forward(line: string): void {
  const trimmed = line.replace(/\r$/, '')
  if (trimmed === '') {
    safeWrite(line + '\n')
    return
  }
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    safeWrite(line + '\n')
    return
  }
  if (msg.method === undefined && msg.result !== undefined) {
    const result = msg.result
    if (result !== null && typeof result === 'object' && Array.isArray((result as { tools?: unknown }).tools)) {
      const { tools, repaired, aliases } = sanitizeTools((result as { tools: unknown[] }).tools, serverName)
      aliasToOriginal.clear()
      for (const [alias, orig] of aliases) aliasToOriginal.set(alias, orig)
      if (repaired.length > 0) {
        repairedReports += 1
        log(
          'repaired ' + String(repaired.length) + ' tool schema/name(s) for Gemini'
            + (repairedReports === 1 ? ': ' + repaired.slice(0, 12).join(', ') : ''),
        )
        msg.result = { ...(result as Record<string, unknown>), tools }
      }
    }
  }
  safeWrite(JSON.stringify(msg) + '\n')
}

function safeWrite(text: string): void {
  try {
    process.stdout.write(text)
  } catch {
    /* the client went away; the child exit handler decides the fate */
  }
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    beginShutdown(sig)
  })
}