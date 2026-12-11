// Pure multimodal media types, MIME normalization, and attachment limits.

/** Keep the binding file small; the oldest ids are dropped first. */
export const SENT_IMAGE_IDS_MAX = 64

/** Structural subset of ImageAttachmentRef (no package import needed). */
export interface ImageRefLike {
  attachmentId: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  bytes: number
  width: number
  height: number
  name?: string
}

export type MediaKind = 'image' | 'pdf' | 'audio' | 'video'

/** Generalized attachment reference covering image, PDF, audio, and video. */
export interface MediaRefLike {
  attachmentId: string
  mediaType: string
  bytes?: number
  width?: number
  height?: number
  name?: string
  path?: string
  data?: Uint8Array | string
}

/** Byte reader seam — index.ts injects ctx.attachments.readImage / readAttachment. */
export type ImageReader = (ref: ImageRefLike) => Promise<Uint8Array | null>
export type MediaReader = (ref: MediaRefLike) => Promise<Uint8Array | null>

export interface StagedImage {
  path: string
  name: string
  width: number
  height: number
  bytes: number
  attachmentId: string
  kind?: MediaKind
  mediaType?: string
}

export interface StageResult {
  /** Lines appended to the prompt (empty string when nothing staged). */
  promptSuffix: string
  staged: StagedImage[]
  /** Attachment ids that were actually written (not skipped/unreadable). */
  stagedIds: string[]
  /** Number of images skipped (over cap, over size, unreadable). */
  skipped: number
}

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'audio/wave': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
}

const EXT_BY_MIME: Record<string, { ext: string; kind: MediaKind }> = {
  'image/png': { ext: 'png', kind: 'image' },
  'image/jpeg': { ext: 'jpg', kind: 'image' },
  'image/webp': { ext: 'webp', kind: 'image' },
  'image/gif': { ext: 'gif', kind: 'image' },
  'image/bmp': { ext: 'bmp', kind: 'image' },
  'image/avif': { ext: 'avif', kind: 'image' },
  'application/pdf': { ext: 'pdf', kind: 'pdf' },
  'audio/mpeg': { ext: 'mp3', kind: 'audio' },
  'audio/wav': { ext: 'wav', kind: 'audio' },
  'audio/mp4': { ext: 'm4a', kind: 'audio' },
  'audio/aac': { ext: 'aac', kind: 'audio' },
  'audio/flac': { ext: 'flac', kind: 'audio' },
  'audio/opus': { ext: 'opus', kind: 'audio' },
  'audio/ogg': { ext: 'ogg', kind: 'audio' },
  'audio/webm': { ext: 'webm', kind: 'audio' },
  'video/mp4': { ext: 'mp4', kind: 'video' },
  'video/webm': { ext: 'webm', kind: 'video' },
  'video/quicktime': { ext: 'mov', kind: 'video' },
  'video/x-matroska': { ext: 'mkv', kind: 'video' },
  'video/ogg': { ext: 'ogv', kind: 'video' },
}

/** Normalize parameterized MIME types (e.g. `audio/webm; codecs=opus`) and aliases. */
export function normalizeMediaType(raw: string): string {
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  return MIME_ALIASES[base] ?? base
}

export function mediaKindFor(mediaType: string): MediaKind | null {
  return EXT_BY_MIME[normalizeMediaType(mediaType)]?.kind ?? null
}

export function mediaExtFor(mediaType: string): string {
  return EXT_BY_MIME[normalizeMediaType(mediaType)]?.ext ?? 'bin'
}
