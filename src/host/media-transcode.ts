// Browser-compatible video/image preparation and bounded disk cache using FFmpeg/FFprobe.
//
// Why this exists: browsers reject many valid local recordings — MP4s encoded
// with `yuvj420p`/`yuv444p`/10-bit pixel formats (common from OpenCV, Python,
// FFmpeg defaults), non-faststart MP4s with `moov` at EOF, HEVC/MPEG-4/AVI/MOV
// containers, or TIFF/HEIC images. We inspect metadata with `ffprobe` (or
// `ffmpeg -i` fallback when `ffprobe` is absent), pass standard H.264/yuv420p
// + faststart MP4 and WebM through with zero overhead, losslessly remux
// container/moov mismatches, and transcode incompatible encodings into a
// bounded disk cache on demand (preferring macOS VideoToolbox with libx264 fallback).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import {
  clearFfmpegDiscoveryCaches,
  defaultProbeWithFfmpeg,
  defaultRunFfmpeg,
  defaultRunProbe,
  detectVideoToolboxSupport,
  findFfmpegBinaries,
  findFfmpegBinariesAsync,
  hasNonEmptyFile,
  inspectMp4Faststart,
  parseFfmpegStreamProbe,
  removeFileQuietly,
  type MediaBinaries,
  type ProbeVideoSummary,
} from './media-ffmpeg.ts'

export {
  detectVideoToolboxSupport,
  findFfmpegBinaries,
  findFfmpegBinariesAsync,
  inspectMp4Faststart,
  parseFfmpegStreamProbe,
  type MediaBinaries,
  type ProbeVideoSummary,
}

export type VideoCompatPlan = 'passthrough' | 'remux' | 'transcode'

export interface MediaTranscodeDeps {
  findBinaries?: () => MediaBinaries | Promise<MediaBinaries>
  runProbe?: (ffprobeBin: string, filePath: string) => Promise<ProbeVideoSummary | null>
  runFfmpeg?: (ffmpegBin: string, args: readonly string[], timeoutMs: number) => Promise<{ ok: boolean; stderr: string }>
  hasVideoToolbox?: (ffmpegBin: string) => boolean | Promise<boolean>
}

export interface PreparedMedia {
  filePath: string
  contentType: string
  size: number
  mtimeMs: number
  transcoded: boolean
  mode: 'original' | 'remux' | 'transcode' | 'image-compat' | 'fallback'
  cacheTag?: string
}

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.ogv', '.avi', '.flv', '.wmv'])
const IMAGE_COMPAT_EXTS = new Set(['.tif', '.tiff', '.heic', '.heif'])
const BROWSER_COMPAT_MP4_AUDIO = new Set(['', 'aac', 'mp3', 'opus'])
const BROWSER_COMPAT_WEBM_VIDEO = new Set(['vp8', 'vp9', 'av1'])
const BROWSER_COMPAT_WEBM_AUDIO = new Set(['', 'opus', 'vorbis'])

const MAX_PROBE_CACHE = 512
const DEFAULT_TRANSCODE_TIMEOUT_MS = 120_000
const DEFAULT_CACHE_MAX_BYTES = 512 * 1024 * 1024
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 3_600_000

const probeCache = new Map<string, ProbeVideoSummary | null>()
const inFlightJobs = new Map<string, Promise<PreparedMedia | null>>()

export function isTranscodableVideoExt(ext: string): boolean {
  return VIDEO_EXTS.has(ext.toLowerCase())
}

export function isCompatImageExt(ext: string): boolean {
  return IMAGE_COMPAT_EXTS.has(ext.toLowerCase())
}

/** Classify whether a probed video can pass through, losslessly remux, or must transcode. */
export function classifyVideoCompat(ext: string, probe: ProbeVideoSummary | null, forceCompat: boolean): VideoCompatPlan {
  if (forceCompat) return 'transcode'
  const lower = ext.toLowerCase()
  if (probe === null) {
    return lower === '.mp4' || lower === '.webm' || lower === '.ogv' ? 'passthrough' : 'transcode'
  }
  const vCodec = probe.videoCodec.toLowerCase()
  const pixFmt = probe.pixFmt.toLowerCase()
  const aCodec = probe.audioCodec.toLowerCase()

  if (lower === '.webm') {
    if (BROWSER_COMPAT_WEBM_VIDEO.has(vCodec) && pixFmt === 'yuv420p' && BROWSER_COMPAT_WEBM_AUDIO.has(aCodec)) {
      return 'passthrough'
    }
    return 'transcode'
  }

  const h264Safe = vCodec === 'h264' && pixFmt === 'yuv420p'
  const audioMp4Safe = BROWSER_COMPAT_MP4_AUDIO.has(aCodec)
  if (h264Safe && audioMp4Safe) {
    if ((lower === '.mp4' || lower === '.m4v') && probe.faststart) return 'passthrough'
    return 'remux'
  }
  return 'transcode'
}

function setProbeCache(key: string, value: ProbeVideoSummary | null): void {
  if (probeCache.size >= MAX_PROBE_CACHE) {
    const oldest = probeCache.keys().next().value
    if (oldest !== undefined) probeCache.delete(oldest)
  }
  probeCache.set(key, value)
}

export function clearMediaTranscodeCachesForTest(): void {
  probeCache.clear()
  inFlightJobs.clear()
  clearFfmpegDiscoveryCaches()
}

function buildVideoTranscodeArgs(filePath: string, tmpPath: string, useVideoToolbox: boolean): string[] {
  const codecArgs = useVideoToolbox
    ? ['-c:v', 'h264_videotoolbox', '-q:v', '65', '-allow_sw', '1']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23']
  return [
    '-y', '-v', 'error', '-i', filePath,
    '-map', '0:v:0', '-map', '0:a:0?',
    ...codecArgs,
    '-pix_fmt', 'yuv420p', '-color_range', 'tv',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-movflags', '+faststart', '-f', 'mp4', tmpPath,
  ]
}

async function resolveVideoProbe(
  bins: MediaBinaries,
  filePath: string,
  size: number,
  mtimeMs: number,
  forceCompat: boolean,
  deps?: MediaTranscodeDeps,
): Promise<ProbeVideoSummary | null> {
  if (forceCompat) return null
  const probeKey = `${filePath}|${size}|${Math.floor(mtimeMs)}`
  if (probeCache.has(probeKey)) return probeCache.get(probeKey) ?? null
  const probe = bins.ffprobe
    ? await (deps?.runProbe ?? defaultRunProbe)(bins.ffprobe, filePath)
    : (deps?.runProbe ? await deps.runProbe(bins.ffmpeg!, filePath) : await defaultProbeWithFfmpeg(bins.ffmpeg!, filePath))
  setProbeCache(probeKey, probe)
  return probe
}

function touchFileQuietly(target: string): boolean {
  try {
    const now = new Date()
    utimesSync(target, now, now)
    return true
  } catch {
    return false
  }
}

function tryReadCachedMedia(
  outPath: string,
  targetMime: string,
  mode: 'remux' | 'transcode' | 'image-compat',
  hash: string,
): PreparedMedia | null {
  if (!existsSync(outPath)) return null
  try {
    const st = statSync(outPath)
    if (!st.isFile() || st.size <= 0) return null
    touchFileQuietly(outPath)
    return {
      filePath: outPath,
      contentType: targetMime,
      size: st.size,
      mtimeMs: st.mtimeMs,
      transcoded: true,
      mode,
      cacheTag: hash.slice(0, 10),
    }
  } catch {
    return null
  }
}

async function executeTranscodeJob(opts: {
  ffmpegBin: string
  filePath: string
  cacheDir: string
  outPath: string
  hash: string
  targetExt: '.mp4' | '.png'
  targetMime: string
  mode: 'remux' | 'transcode' | 'image-compat'
  deps?: MediaTranscodeDeps
}): Promise<PreparedMedia | null> {
  const { ffmpegBin, filePath, cacheDir, outPath, hash, targetExt, targetMime, mode, deps } = opts
  mkdirSync(cacheDir, { recursive: true })
  const stamp = `${process.pid}.${Date.now()}`
  const firstTmp = join(cacheDir, `.${hash}.${stamp}.a1.tmp${targetExt}`)
  const fallbackTmp = join(cacheDir, `.${hash}.${stamp}.a2.tmp${targetExt}`)
  const createdTemps = new Set<string>([firstTmp])
  let winnerTmp: string | null = null

  try {
    const useVt = mode === 'transcode'
      && await Promise.resolve((deps?.hasVideoToolbox ?? detectVideoToolboxSupport)(ffmpegBin))
    const args: string[] = mode === 'image-compat'
      ? ['-y', '-v', 'error', '-i', filePath, '-frames:v', '1', firstTmp]
      : mode === 'remux'
        ? ['-y', '-v', 'error', '-i', filePath, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', firstTmp]
        : buildVideoTranscodeArgs(filePath, firstTmp, useVt)

    const runner = deps?.runFfmpeg ?? defaultRunFfmpeg
    const deadline = Date.now() + DEFAULT_TRANSCODE_TIMEOUT_MS
    let run = await runner(ffmpegBin, args, DEFAULT_TRANSCODE_TIMEOUT_MS)
    if (run.ok && hasNonEmptyFile(firstTmp)) {
      winnerTmp = firstTmp
    } else if (useVt) {
      const remainingMs = deadline - Date.now()
      if (remainingMs > 1_000) {
        createdTemps.add(fallbackTmp)
        run = await runner(ffmpegBin, buildVideoTranscodeArgs(filePath, fallbackTmp, false), remainingMs)
        if (run.ok && hasNonEmptyFile(fallbackTmp)) {
          winnerTmp = fallbackTmp
        }
      }
    }

    if (winnerTmp === null) return null
    try {
      renameSync(winnerTmp, outPath)
      createdTemps.delete(winnerTmp)
    } catch {
      if (!existsSync(outPath)) return null
    }
    const finalStat = statSync(outPath)
    if (!finalStat.isFile() || finalStat.size <= 0) return null
    return {
      filePath: outPath,
      contentType: targetMime,
      size: finalStat.size,
      mtimeMs: finalStat.mtimeMs,
      transcoded: true,
      mode,
      cacheTag: hash.slice(0, 10),
    }
  } catch {
    return null
  } finally {
    for (const tmp of createdTemps) {
      removeFileQuietly(tmp)
    }
  }
}

/**
 * Prepare a browser-playable copy of a video or compat-needing image when
 * needed. Original files that are already browser-compatible pass straight
 * through with zero transcode latency.
 */
export async function prepareCompatibleMedia(opts: {
  filePath: string
  ext: string
  contentType: string
  size: number
  mtimeMs: number
  cacheDir: string
  forceCompat?: boolean
  raw?: boolean
  deps?: MediaTranscodeDeps
}): Promise<PreparedMedia> {
  const { filePath, ext, contentType, size, mtimeMs, cacheDir, forceCompat = false, raw = false, deps } = opts
  const original: PreparedMedia = {
    filePath,
    contentType,
    size,
    mtimeMs,
    transcoded: false,
    mode: 'original',
  }
  if (raw) return original

  const isVideo = isTranscodableVideoExt(ext)
  const isImageCompat = isCompatImageExt(ext)
  if (!isVideo && !isImageCompat) return original

  const bins = await Promise.resolve((deps?.findBinaries ?? findFfmpegBinariesAsync)())
  if (!bins.ffmpeg) return original

  let targetExt: '.mp4' | '.png'
  let targetMime: string
  let mode: 'remux' | 'transcode' | 'image-compat'

  if (isImageCompat) {
    targetExt = '.png'
    targetMime = 'image/png'
    mode = 'image-compat'
  } else {
    const probe = await resolveVideoProbe(bins, filePath, size, mtimeMs, forceCompat, deps)
    const plan = classifyVideoCompat(ext, probe, forceCompat)
    if (plan === 'passthrough') return original
    targetExt = '.mp4'
    targetMime = 'video/mp4'
    mode = plan
  }

  const hash = createHash('sha256')
    .update(`${filePath}|${size}|${Math.floor(mtimeMs)}|${mode}|v1`)
    .digest('hex')
    .slice(0, 24)
  const outPath = join(cacheDir, `${hash}${targetExt}`)
  const cached = tryReadCachedMedia(outPath, targetMime, mode, hash)
  if (cached !== null) return cached

  let job = inFlightJobs.get(hash)
  if (!job) {
    job = executeTranscodeJob({
      ffmpegBin: bins.ffmpeg,
      filePath,
      cacheDir,
      outPath,
      hash,
      targetExt,
      targetMime,
      mode,
      ...(deps !== undefined ? { deps } : {}),
    }).finally(() => {
      if (inFlightJobs.get(hash) === job) inFlightJobs.delete(hash)
    })
    inFlightJobs.set(hash, job)
  }

  const ready = await job
  return ready !== null ? ready : { ...original, mode: 'fallback' }
}

/** Evict stale and oldest transcoded media files to keep disk usage bounded. */
export async function sweepMediaCache(
  cacheDir: string,
  maxBytes = DEFAULT_CACHE_MAX_BYTES,
  ttlMs = DEFAULT_CACHE_TTL_MS,
): Promise<number> {
  if (!existsSync(cacheDir)) return 0
  let removed = 0
  const now = Date.now()
  const entries: Array<{ path: string; size: number; mtimeMs: number }> = []
  try {
    for (const name of readdirSync(cacheDir)) {
      const full = join(cacheDir, name)
      try {
        const st = statSync(full)
        if (!st.isFile()) continue
        const isOrphanTmp = name.startsWith('.') && now - st.mtimeMs > 10 * 60_000
        if (isOrphanTmp || (ttlMs > 0 && now - st.mtimeMs > ttlMs)) {
          rmSync(full, { force: true })
          removed++
          continue
        }
        entries.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
      } catch {
        continue
      }
    }
    let total = entries.reduce((sum, e) => sum + e.size, 0)
    if (maxBytes > 0 && total > maxBytes) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
      for (const ent of entries) {
        if (total <= maxBytes) break
        if (removeFileQuietly(ent.path)) {
          total -= ent.size
          removed++
        }
      }
    }
  } catch {
    return removed
  }
  return removed
}
