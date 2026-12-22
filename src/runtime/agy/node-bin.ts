// Resolve a lightweight real `node` runtime for stdio MCP shims when the host
// process is Electron (avoiding ~68 MB RSS Electron clones per MCP server).
import { execFileSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export interface LightweightNodeRuntime {
  nodeBin: string
  isElectron: boolean
}

let cachedElectronRuntime: LightweightNodeRuntime | null = null

export function resetLightweightNodeRuntimeCache(): void {
  cachedElectronRuntime = null
}

function candidateNodePaths(): string[] {
  const isWin = process.platform === 'win32'
  const exe = isWin ? 'node.exe' : 'node'
  const out: string[] = []
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (dir !== '') out.push(join(dir, exe))
  }
  if (isWin) {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    out.push(join(pf, 'nodejs', exe))
    const local = process.env.LOCALAPPDATA ?? ''
    if (local) out.push(join(local, 'Volta', 'bin', exe))
  } else {
    const home = homedir()
    out.push('/opt/homebrew/bin/node', '/usr/local/bin/node')
    out.push(join(home, '.volta', 'bin', 'node'))
    out.push(join(home, '.local', 'share', 'fnm', 'current', 'bin', 'node'))
    out.push('/usr/bin/node')
  }
  return out
}

function isUsableNode18Plus(cand: string): boolean {
  try {
    accessSync(cand, constants.F_OK)
    execFileSync(cand, ['-e', 'process.exit(parseInt(process.versions.node,10)>=18?0:1)'], {
      timeout: 1_500,
      windowsHide: true,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

export function resolveLightweightNodeRuntime(opts?: {
  execPath?: string
  isElectron?: boolean
}): LightweightNodeRuntime {
  const execPath = opts?.execPath ?? process.execPath
  const isElectron = opts?.isElectron ?? (process.versions.electron !== undefined)
  if (!isElectron) return { nodeBin: execPath, isElectron: false }
  if (!opts && cachedElectronRuntime !== null) return cachedElectronRuntime

  let resolved: LightweightNodeRuntime = { nodeBin: execPath, isElectron: true }
  for (const cand of candidateNodePaths()) {
    if (cand === execPath) continue
    if (isUsableNode18Plus(cand)) {
      resolved = { nodeBin: cand, isElectron: false }
      break
    }
  }
  if (!opts) cachedElectronRuntime = resolved
  return resolved
}
