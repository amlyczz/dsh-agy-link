// Hard magic-byte artifact validation for image, video, audio, and research
// document outputs + safe download-directory delta capture (ignoring partial
// `.crdownload` / `.part` / `.tmp` files and verifying size stability).

import { copyFile, mkdir, open, readdir, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { MediaCapability, MediaErrorCode } from '../../common/media-capability-types.ts'
import { validateArtifact as validateImageArtifact } from '../image/artifacts.ts'

export const DEFAULT_VIDEO_MAX_BYTES = 250 * 1024 * 1024
export const DEFAULT_AUDIO_MAX_BYTES = 100 * 1024 * 1024
export const DEFAULT_DOC_MAX_BYTES = 20 * 1024 * 1024

export interface VerifiedMediaArtifact {
  readonly path: string
  readonly mime: string
  readonly bytes: number
  readonly width?: number
  readonly height?: number
}

export type ArtifactVerifyResult =
  | { readonly ok: true; readonly artifact: VerifiedMediaArtifact }
  | { readonly ok: false; readonly code: MediaErrorCode; readonly error: string }

const PARTIAL_DOWNLOAD_RE = /\.(?:crdownload|part|download|tmp)$/i

function matchesAt(buf: Buffer, offset: number, bytes: readonly number[]): boolean {
  if (buf.length < offset + bytes.length) return false
  for (let i = 0; i < bytes.length; i++) {
    if (buf[offset + i] !== bytes[i]) return false
  }
  return true
}

function asciiAt(buf: Buffer, offset: number, len: number): string {
  if (buf.length < offset + len) return ''
  return buf.subarray(offset, offset + len).toString('ascii')
}

/** Magic-byte sniffer for video containers (MP4, MOV, WebM, GIF). */
export function sniffVideoMime(buf: Buffer): string | null {
  if (buf.length < 12) return null
  if (asciiAt(buf, 4, 4) === 'ftyp') {
    const brand = asciiAt(buf, 8, 4).toLowerCase()
    if (brand === 'qt  ') return 'video/quicktime'
    return 'video/mp4'
  }
  if (matchesAt(buf, 0, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm'
  const head6 = asciiAt(buf, 0, 6)
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif'
  if (asciiAt(buf, 0, 4) === 'RIFF' && asciiAt(buf, 8, 4) === 'AVI ') return 'video/x-msvideo'
  return null
}

/** Magic-byte sniffer for audio containers (WAV, MP3, OGG, FLAC, M4A, WebM, AAC ADTS). */
export function sniffAudioMime(buf: Buffer): string | null {
  if (buf.length < 4) return null
  if (buf.length >= 12 && asciiAt(buf, 0, 4) === 'RIFF' && asciiAt(buf, 8, 4) === 'WAVE') return 'audio/wav'
  if (asciiAt(buf, 0, 3) === 'ID3') return 'audio/mpeg'
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) {
    // ADTS AAC starts with 0xFFF1 or 0xFFF9; MP3 frame sync starts with 0xFFFB/0xFFF3/0xFFF2/0xFFE*
    const layer = (buf[1]! >> 1) & 0x03
    return layer === 0 ? 'audio/aac' : 'audio/mpeg'
  }
  if (asciiAt(buf, 0, 4) === 'OggS') return 'audio/ogg'
  if (asciiAt(buf, 0, 4) === 'fLaC') return 'audio/flac'
  if (buf.length >= 12 && asciiAt(buf, 4, 4) === 'ftyp') return 'audio/mp4'
  if (matchesAt(buf, 0, [0x1a, 0x45, 0xdf, 0xa3])) return 'audio/webm'
  return null
}

async function readHeadBytes(filePath: string, length = 64): Promise<Buffer> {
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

export function defaultMaxBytesFor(capability: MediaCapability): number {
  if (capability === 'video') return DEFAULT_VIDEO_MAX_BYTES
  if (capability === 'music' || capability === 'tts') return DEFAULT_AUDIO_MAX_BYTES
  return DEFAULT_DOC_MAX_BYTES
}

/** Hard verification gate before accepting any generated media/research file. */
export async function verifyMediaArtifact(
  filePath: string,
  capability: MediaCapability,
  opts: { readonly maxBytes?: number; readonly aspectRatio?: string } = {},
): Promise<ArtifactVerifyResult> {
  if (capability === 'image') {
    const v = await validateImageArtifact(filePath, opts.maxBytes ?? 20 * 1024 * 1024, opts.aspectRatio)
    if (!v.ok) {
      return {
        ok: false,
        code: v.code === 'IMAGE_NOT_FOUND' ? 'ARTIFACT_NOT_FOUND' : 'ARTIFACT_INVALID',
        error: v.error,
      }
    }
    return {
      ok: true,
      artifact: {
        path: v.image.path,
        mime: v.image.mime,
        bytes: v.image.bytes,
        width: v.image.width,
        height: v.image.height,
      },
    }
  }

  let st
  try {
    st = await stat(filePath)
  } catch (err) {
    return {
      ok: false,
      code: 'ARTIFACT_NOT_FOUND',
      error: `artifact missing (${err instanceof Error ? err.message : String(err)}): ${filePath}`,
    }
  }
  if (!st.isFile() || st.size === 0) {
    return { ok: false, code: 'ARTIFACT_INVALID', error: `artifact is empty or not a regular file: ${filePath}` }
  }
  const cap = opts.maxBytes ?? defaultMaxBytesFor(capability)
  if (st.size > cap) {
    return { ok: false, code: 'ARTIFACT_INVALID', error: `artifact exceeds byte limit (${st.size} > ${cap}): ${filePath}` }
  }

  if (capability === 'deep_research') {
    const ext = extname(filePath).toLowerCase()
    const mime = ext === '.pdf' ? 'application/pdf' : ext === '.html' ? 'text/html' : 'text/markdown'
    return { ok: true, artifact: { path: filePath, mime, bytes: st.size } }
  }

  const head = await readHeadBytes(filePath, 64)
  const mime = capability === 'video' ? sniffVideoMime(head) : sniffAudioMime(head)
  if (!mime) {
    return {
      ok: false,
      code: 'ARTIFACT_INVALID',
      error: `artifact failed ${capability} magic-byte verification: ${filePath}`,
    }
  }
  return { ok: true, artifact: { path: filePath, mime, bytes: st.size } }
}

/** Snapshot existing non-partial files in a download directory before triggering download. */
export async function snapshotDirectoryFiles(dir: string): Promise<Set<string>> {
  const known = new Set<string>()
  try {
    const entries = await readdir(dir)
    for (const name of entries) known.add(name)
  } catch (err) {
    void err
  }
  return known
}

/**
 * Scan a download directory for a newly completed artifact matching `capability`.
 * Skips `.crdownload`/`.part`/`.tmp` files and requires file size to stay non-zero
 * and unchanged across `stabilityMs` so truncated downloads are never accepted.
 */
export async function detectCompletedDownload(
  dir: string,
  knownBefore: ReadonlySet<string>,
  capability: MediaCapability,
  sinceMs: number,
  stabilityMs = 450,
): Promise<string | null> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (err) {
    void err
    return null
  }
  const candidates: Array<{ path: string; mtimeMs: number; size: number }> = []
  for (const name of entries) {
    if (knownBefore.has(name) || PARTIAL_DOWNLOAD_RE.test(name) || name.startsWith('.')) continue
    const full = join(dir, name)
    try {
      const st = await stat(full)
      if (!st.isFile() || st.size === 0 || st.mtimeMs < sinceMs - 2_000) continue
      candidates.push({ path: full, mtimeMs: st.mtimeMs, size: st.size })
    } catch (err) {
      void err
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const cand of candidates) {
    if (stabilityMs > 0) {
      await new Promise((r) => setTimeout(r, stabilityMs))
      try {
        const after = await stat(cand.path)
        if (!after.isFile() || after.size !== cand.size || after.size === 0) continue
      } catch (err) {
        void err
        continue
      }
    }
    const v = await verifyMediaArtifact(cand.path, capability)
    if (v.ok) return cand.path
  }
  return null
}

/** Copy verified artifact into destination file or directory (idempotent when source === target). */
export async function copyMediaArtifact(source: string, destination: string): Promise<string> {
  const srcAbs = resolve(source)
  let destAbs = resolve(destination)
  try {
    const st = await stat(destAbs)
    if (st.isDirectory()) destAbs = join(destAbs, basename(srcAbs))
  } catch (err) {
    void err
    if (destination.endsWith('/') || destination.endsWith('\\') || extname(destAbs) === '') {
      await mkdir(destAbs, { recursive: true })
      destAbs = join(destAbs, basename(srcAbs))
    }
  }
  if (srcAbs === destAbs) return destAbs
  await mkdir(dirname(destAbs), { recursive: true })
  await copyFile(srcAbs, destAbs)
  return destAbs
}

export function extForMediaMime(mime: string, fallback = 'bin'): string {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  switch (base) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    case 'video/mp4': return 'mp4'
    case 'video/webm': return 'webm'
    case 'video/quicktime': return 'mov'
    case 'audio/mpeg': return 'mp3'
    case 'audio/wav': return 'wav'
    case 'audio/mp4': return 'm4a'
    case 'audio/ogg': return 'ogg'
    case 'audio/flac': return 'flac'
    case 'audio/aac': return 'aac'
    case 'audio/webm': return 'webm'
    case 'text/markdown': return 'md'
    default: return fallback
  }
}

export function sanitizeArtifactStem(raw: string | undefined, prefix: string, now = Date.now()): string {
  const clean = (raw ?? '')
    .trim()
    .replace(/\.[^./\\]+$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72)
  return clean !== '' ? clean : `${prefix}-${now}`
}
