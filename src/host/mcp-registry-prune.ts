// Which of this plugin's own agy MCP registry entries are dead.
//
// Split from mcp-bridge.ts: the bridge is a server, this is the bookkeeping of
// what previous hosts left in agy's registry file. It runs even when the bridge
// is off (issue #243), so it must not depend on the server half.
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { BRIDGE_SERVER_KEY, writePrivateMcpFile } from './mcp-registry.ts'

const MCP_SERVER_KEY = BRIDGE_SERVER_KEY

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function pruneBridgeEntries(servers: Record<string, unknown>, keepKey?: string): number {
  let removed = 0
  if (MCP_SERVER_KEY in servers) {
    delete servers[MCP_SERVER_KEY]
    removed++
  }
  for (const [existingKey, val] of Object.entries(servers)) {
    if (existingKey === keepKey || !existingKey.startsWith(MCP_SERVER_KEY + '-')) continue
    const envObj = (val as { env?: Record<string, unknown> } | null)?.env
    const rawPid = envObj?.DSH_MCP_PID
    const legacyWithoutPid = rawPid === undefined
    const deadPid = typeof rawPid === 'string' && /^\d+$/.test(rawPid) && !isPidAlive(Number(rawPid))
    if (legacyWithoutPid || deadPid) {
      delete servers[existingKey]
      removed++
    }
  }
  return removed
}

export function pruneDeadBridgeEntries(file: string, log?: (message: string) => void): number {
  let previous: string
  try {
    if (!existsSync(file)) return 0
    previous = readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  let root: Record<string, unknown>
  try {
    const parsed = JSON.parse(previous) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 0
    root = parsed as Record<string, unknown>
  } catch {
    return 0
  }
  const servers = root.mcpServers
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return 0
  const removed = pruneBridgeEntries(servers as Record<string, unknown>)
  if (removed === 0) return 0
  try {
    writePrivateMcpFile(file, JSON.stringify(root, null, 2) + '\n')
  } catch {
    return 0
  }
  log?.(`[mcp] pruned ${removed} dead bridge entr${removed === 1 ? 'y' : 'ies'} from ${basename(file)}`)
  return removed
}
