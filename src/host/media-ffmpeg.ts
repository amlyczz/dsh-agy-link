// Async/sync FFmpeg binary discovery, VideoToolbox capability probing, MP4
// faststart box inspection, and kill-escalating child-process execution.
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface ProbeVideoSummary {
  videoCodec: string
  pixFmt: string
  audioCodec: string
  faststart: boolean
}

export interface MediaBinaries {
  ffmpeg: string | null
  ffprobe: string | null
}

export interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

const KILL_ESCALATION_MS = 1_500
const KILL_SETTLE_GUARD_MS = 3_000

let cachedBins: MediaBinaries | null = null
let cachedBinsPromise: Promise<MediaBinaries> | null = null
let discoveryGeneration = 0
const cachedVideoToolbox = new Map<string, Promise<boolean>>()

function tryKillChild(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): boolean {
  if (child.exitCode !== null || child.signalCode !== null) return false
  try {
    return child.kill(signal)
  } catch {
    return false
  }
}

export function removeFileQuietly(target: string): boolean {
  try {
    rmSync(target, { force: true })
    return true
  } catch {
    return false
  }
}

export function hasNonEmptyFile(target: string): boolean {
  try {
    const st = statSync(target)
    return st.isFile() && st.size > 0
  } catch {
    return false
  }
}

/**
 * Run a child process asynchronously with timeout -> SIGTERM -> SIGKILL
 * escalation, settling only after `close` (or a hard post-SIGKILL guard)
 * so retries never race a still-writing process.
 */
export function runCommandAsync(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
  opts: { maxStdout?: number; maxStderr?: number; killEscalationMs?: number; killSettleGuardMs?: number } = {},
): Promise<CommandResult> {
  const maxStdout = opts.maxStdout ?? 0
  const maxStderr = opts.maxStderr ?? 0
  const killEscalationMs = opts.killEscalationMs ?? KILL_ESCALATION_MS
  const killSettleGuardMs = opts.killSettleGuardMs ?? KILL_SETTLE_GUARD_MS
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let guardTimer: ReturnType<typeof setTimeout> | null = null

    const clearAll = (): void => {
      clearTimeout(timer)
      if (killTimer !== null) clearTimeout(killTimer)
      if (guardTimer !== null) clearTimeout(guardTimer)
    }
    const done = (code: number | null): void => {
      if (settled) return
      settled = true
      clearAll()
      resolve({ code, stdout, stderr, timedOut })
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(bin, [...args], {
        windowsHide: true,
        stdio: ['ignore', maxStdout > 0 ? 'pipe' : 'ignore', maxStderr > 0 ? 'pipe' : 'ignore'],
      })
    } catch (err) {
      stderr = String(err)
      settled = true
      resolve({ code: null, stdout, stderr, timedOut: false })
      return
    }

    const timer = setTimeout(() => {
      timedOut = true
      stderr += '\nprocess timed out'
      tryKillChild(child, 'SIGTERM')
      killTimer = setTimeout(() => {
        tryKillChild(child, 'SIGKILL')
        guardTimer = setTimeout(() => done(null), killSettleGuardMs)
        guardTimer.unref?.()
      }, killEscalationMs)
      killTimer.unref?.()
    }, Math.max(50, timeoutMs))
    timer.unref?.()

    if (maxStdout > 0) {
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < maxStdout) stdout += chunk.toString('utf8')
      })
    }
    if (maxStderr > 0) {
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < maxStderr) stderr += chunk.toString('utf8')
      })
    }
    child.on('error', (err) => {
      if (timedOut) return
      stderr += '\n' + String(err)
      done(null)
    })
    child.on('close', (code) => {
      done(timedOut ? null : code)
    })
  })
}

function testExecutableSync(cmd: string): boolean {
  try {
    const res = spawnSync(cmd, ['-version'], { timeout: 3000, windowsHide: true, stdio: 'ignore' })
    return res.status === 0
  } catch {
    return false
  }
}

async function testExecutableAsync(cmd: string): Promise<boolean> {
  const res = await runCommandAsync(cmd, ['-version'], 3000)
  return !res.timedOut && res.code === 0
}

function posixCandidates(name: 'ffmpeg' | 'ffprobe'): string[] {
  if (process.platform === 'win32') return []
  return [
    join(homedir(), '.local', 'bin', name),
    join('/opt/homebrew/bin', name),
    join('/usr/local/bin', name),
  ]
}

export function findWinGetFfmpegBinary(
  name: 'ffmpeg.exe' | 'ffprobe.exe',
  opts?: { platform?: NodeJS.Platform; localAppData?: string; fallbackDir?: string },
): string | null {
  if ((opts?.platform ?? process.platform) !== 'win32') return null
  const localAppData = opts?.localAppData ?? process.env.LOCALAPPDATA
  let scanErrored = false
  if (localAppData) {
    const pkgRoot = join(localAppData, 'Microsoft', 'WinGet', 'Packages')
    try {
      if (existsSync(pkgRoot)) {
        for (const pkg of readdirSync(pkgRoot)) {
          if (!/ffmpeg/i.test(pkg)) continue
          const pkgDir = join(pkgRoot, pkg)
          const direct = join(pkgDir, 'bin', name)
          if (existsSync(direct)) return direct
          for (const sub of readdirSync(pkgDir)) {
            const nested = join(pkgDir, sub, 'bin', name)
            if (existsSync(nested)) return nested
          }
        }
      }
    } catch {
      scanErrored = true
    }
  }
  const fallback = join(opts?.fallbackDir ?? 'C:\\ffmpeg\\bin', name)
  if (existsSync(fallback)) return fallback
  return scanErrored ? null : null
}

function findPosixFfmpegBinarySync(name: 'ffmpeg' | 'ffprobe'): string | null {
  for (const candidate of posixCandidates(name)) {
    if (existsSync(candidate) && testExecutableSync(candidate)) return candidate
  }
  return null
}

async function findBinaryAsync(name: 'ffmpeg' | 'ffprobe'): Promise<string | null> {
  if (await testExecutableAsync(name)) return name
  if (process.platform === 'win32') {
    return findWinGetFfmpegBinary(name === 'ffmpeg' ? 'ffmpeg.exe' : 'ffprobe.exe')
  }
  for (const candidate of posixCandidates(name)) {
    if (existsSync(candidate) && (await testExecutableAsync(candidate))) return candidate
  }
  return null
}

/**
 * Asynchronously probe whether `ffmpegBin` supports macOS VideoToolbox H.264
 * encoding. Shares a cached promise per binary path so cold requests never
 * block the Node event loop or spawn duplicate probes.
 */
export function detectVideoToolboxSupport(
  ffmpegBin: string,
  opts?: { platform?: NodeJS.Platform; timeoutMs?: number },
): Promise<boolean> {
  const platform = opts?.platform ?? process.platform
  if (platform !== 'darwin') return Promise.resolve(false)
  const cacheKey = `${platform}:${ffmpegBin}`
  const existing = cachedVideoToolbox.get(cacheKey)
  if (existing !== undefined) return existing
  const promise = runCommandAsync(ffmpegBin, ['-hide_banner', '-encoders'], opts?.timeoutMs ?? 3000, {
    maxStdout: 128_000,
    maxStderr: 16_000,
  }).then((res) => !res.timedOut && res.code === 0 && /\bh264_videotoolbox\b/.test(res.stdout))
  cachedVideoToolbox.set(cacheKey, promise)
  return promise
}

/** Non-blocking async FFmpeg/FFprobe discovery with shared cached promise. */
export function findFfmpegBinariesAsync(): Promise<MediaBinaries> {
  if (cachedBins !== null) return Promise.resolve(cachedBins)
  if (cachedBinsPromise !== null) return cachedBinsPromise
  const gen = discoveryGeneration
  const pending = Promise.all([findBinaryAsync('ffmpeg'), findBinaryAsync('ffprobe')])
    .then(([ffmpeg, ffprobe]) => {
      const result: MediaBinaries = { ffmpeg, ffprobe }
      if (gen === discoveryGeneration) {
        cachedBins = result
      }
      return result
    })
  cachedBinsPromise = pending
  return pending
}

export function findFfmpegBinaries(): MediaBinaries {
  if (cachedBins !== null) return cachedBins
  const ffmpeg = testExecutableSync('ffmpeg')
    ? 'ffmpeg'
    : (process.platform === 'win32' ? findWinGetFfmpegBinary('ffmpeg.exe') : findPosixFfmpegBinarySync('ffmpeg'))
  const ffprobe = testExecutableSync('ffprobe')
    ? 'ffprobe'
    : (process.platform === 'win32' ? findWinGetFfmpegBinary('ffprobe.exe') : findPosixFfmpegBinarySync('ffprobe'))
  cachedBins = { ffmpeg, ffprobe }
  return cachedBins
}

export function clearFfmpegDiscoveryCaches(): void {
  discoveryGeneration++
  cachedBins = null
  cachedBinsPromise = null
  cachedVideoToolbox.clear()
}

function closeFdQuietly(fd: number): boolean {
  try {
    closeSync(fd)
    return true
  } catch {
    return false
  }
}

/**
 * Inspect top-level ISO BMFF (MP4/MOV) boxes to verify whether `moov` appears
 * before `mdat` (faststart). Reads only 8/16-byte box headers.
 */
export function inspectMp4Faststart(filePath: string): boolean {
  let fd: number | null = null
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size < 16) return true
    fd = openSync(filePath, 'r')
    const header = Buffer.allocUnsafe(16)
    let offset = 0
    let seenMdat = false
    for (let i = 0; i < 64 && offset + 8 <= st.size; i++) {
      const read = readSync(fd, header, 0, Math.min(16, st.size - offset), offset)
      if (read < 8) break
      let boxSize = header.readUInt32BE(0)
      const boxType = header.toString('ascii', 4, 8)
      if (boxSize === 1) {
        if (read < 16) break
        const hi = header.readUInt32BE(8)
        const lo = header.readUInt32BE(12)
        boxSize = hi * 0x100000000 + lo
      } else if (boxSize === 0) {
        boxSize = st.size - offset
      }
      if (boxType === 'moov') return !seenMdat
      if (boxType === 'mdat') seenMdat = true
      if (boxSize < 8) break
      offset += boxSize
    }
    return !seenMdat
  } catch {
    return true
  } finally {
    if (fd !== null) closeFdQuietly(fd)
  }
}

/** Parse video/audio stream codecs from `ffmpeg -hide_banner -i <file>` stderr (line-anchored). */
export function parseFfmpegStreamProbe(stderr: string, filePath: string): ProbeVideoSummary | null {
  const vMatch = stderr.match(/^\s*Stream #[^\n]*?:\s*Video:\s*([a-zA-Z0-9_+-]+)[^,\n]*,\s*([a-zA-Z0-9_+-]+)/m)
  if (!vMatch) return null
  const aMatch = stderr.match(/^\s*Stream #[^\n]*?:\s*Audio:\s*([a-zA-Z0-9_+-]+)/m)
  return {
    videoCodec: vMatch[1]!.toLowerCase(),
    pixFmt: vMatch[2]!.toLowerCase(),
    audioCodec: aMatch ? aMatch[1]!.toLowerCase() : '',
    faststart: inspectMp4Faststart(filePath),
  }
}

export async function defaultProbeWithFfmpeg(ffmpegBin: string, filePath: string): Promise<ProbeVideoSummary | null> {
  const res = await runCommandAsync(ffmpegBin, ['-hide_banner', '-i', filePath], 10_000, { maxStderr: 64_000 })
  if (res.timedOut) return null
  return parseFfmpegStreamProbe(res.stderr, filePath)
}

export async function defaultRunProbe(ffprobeBin: string, filePath: string): Promise<ProbeVideoSummary | null> {
  const res = await runCommandAsync(
    ffprobeBin,
    ['-v', 'error', '-print_format', 'json', '-show_streams', filePath],
    10_000,
    { maxStdout: 256_000 },
  )
  if (res.timedOut || res.code !== 0 || res.stdout.trim() === '') return null
  try {
    const parsed = JSON.parse(res.stdout) as { streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string }> }
    const streams = Array.isArray(parsed.streams) ? parsed.streams : []
    const video = streams.find((s) => s.codec_type === 'video')
    const audio = streams.find((s) => s.codec_type === 'audio')
    if (!video) return null
    return {
      videoCodec: String(video.codec_name ?? ''),
      pixFmt: String(video.pix_fmt ?? ''),
      audioCodec: String(audio?.codec_name ?? ''),
      faststart: inspectMp4Faststart(filePath),
    }
  } catch {
    return null
  }
}

export async function defaultRunFfmpeg(
  ffmpegBin: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stderr: string }> {
  const res = await runCommandAsync(ffmpegBin, args, timeoutMs, { maxStderr: 16_000 })
  return { ok: !res.timedOut && res.code === 0, stderr: res.stderr }
}
