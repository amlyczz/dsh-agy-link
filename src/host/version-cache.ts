// Disk-backed agy version cache. A matching binary path/mtime/size avoids an
// expensive cold spawn during Host startup; changed binaries re-probe normally.
import { readFileSync, statSync } from 'node:fs'
import { writeFileAtomicSync } from '../common/atomic-write.ts'

interface VersionCacheRecord {
  version: string
  binaryPath: string
  binaryMtimeMs: number
  binarySize: number
}

function binaryFingerprint(bin: string): Omit<VersionCacheRecord, 'version'> | null {
  try {
    const st = statSync(bin)
    if (!st.isFile()) return null
    return { binaryPath: bin, binaryMtimeMs: st.mtimeMs, binarySize: st.size }
  } catch {
    return null
  }
}

function readCache(cacheFile: string, bin: string): string | null {
  const fingerprint = binaryFingerprint(bin)
  if (!fingerprint) return null
  try {
    if (statSync(cacheFile).size > 4_096) return null
    const record = JSON.parse(readFileSync(cacheFile, 'utf8')) as Partial<VersionCacheRecord>
    if (record.binaryPath !== fingerprint.binaryPath
      || record.binaryMtimeMs !== fingerprint.binaryMtimeMs
      || record.binarySize !== fingerprint.binarySize
      || typeof record.version !== 'string'
      || !/^\d+\.\d+\.\d+$/.test(record.version)) return null
    return record.version
  } catch {
    return null
  }
}

function writeCache(cacheFile: string, bin: string, version: string): void {
  const fingerprint = binaryFingerprint(bin)
  if (!fingerprint) return
  try {
    writeFileAtomicSync(cacheFile, JSON.stringify({ version, ...fingerprint }))
  } catch {
    return
  }
}

export async function resolveVersionWithCache(opts: {
  bin: string
  cacheFile: string
  probe: () => Promise<string | null>
}): Promise<string | null> {
  const cached = readCache(opts.cacheFile, opts.bin)
  if (cached !== null) return cached
  const version = await opts.probe()
  if (version !== null) writeCache(opts.cacheFile, opts.bin, version)
  return version
}
