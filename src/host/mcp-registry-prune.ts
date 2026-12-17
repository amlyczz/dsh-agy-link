// Which of this plugin's own agy MCP registry entries are dead.
//
// Split from mcp-bridge.ts: the bridge is a server, this is the bookkeeping of
// what previous hosts left in agy's registry file. It runs even when the bridge
// is off (issue #243), so it must not depend on the server half.
import { readJsonConfigFileSync } from '../common/json-config-file.ts'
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
  // Exists-but-unreadable registries are preserved with a warning, never
  // treated as empty (issue #379); pruning retries on the next sync.
  const read = readJsonConfigFileSync(file)
  if (read.status === 'missing') return 0
  if (read.status === 'unreadable') {
    log?.(`[mcp] preserving existing MCP config ${file} (${read.reason}); dead-entry prune skipped, will retry on next sync`)
    return 0
  }
  const root = read.doc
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
