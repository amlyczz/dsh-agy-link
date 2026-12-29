// /agy image — generate or edit images inline from chat via ImageService.
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { isAbsolute, resolve } from 'node:path'
import { stateDir } from '../../common/config.ts'
import { isMediaBackendId, type MediaBackendPreference } from '../../common/media-capability-types.ts'
import { formatImageResultMarkdown } from '../image-tool.ts'
import type { ImageRequest } from '../image.ts'
import { defaultMediaDir, stageImages, type ImageReader, type ImageRefLike } from '../media.ts'
import { err, ok, type CommandContext, type CommandDeps } from './command-context.ts'
import { resolveSessionWorkspace } from './slash-context.ts'

const IMAGE_USAGE = [
  'Usage: `/agy image <prompt> [-a <ratio>] [-n <name>] [-i <refPath>] [-o <outPath>] [--model <id>] [--effort <level>]`',
  'Aliases: `/agy img ...`',
].join('\n')

/** Tokenize shell-like command arguments while preserving single/double quotes. */
export function tokenizeImageArgs(input: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let hasToken = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote !== null) {
      if (ch === '\\' && i + 1 < input.length && (input[i + 1] === quote || input[i + 1] === '\\')) {
        cur += input[++i]
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur)
        cur = ''
        hasToken = false
      }
      continue
    }
    cur += ch
    hasToken = true
  }
  if (hasToken) tokens.push(cur)
  return tokens
}

export function parseImageCommandInput(raw: string): ImageRequest | { error: string } {
  const afterSub = raw.trim().replace(/^(?:\/agy\s+)?(?:image|img)\s*/i, '').trim()
  if (afterSub === '') return { error: IMAGE_USAGE }
  const tokens = tokenizeImageArgs(afterSub)
  const promptParts: string[] = []
  const refs: string[] = []
  let name: string | undefined
  let aspectRatio: string | undefined
  let outPath: string | undefined
  let model: string | undefined
  let effort: string | undefined
  let backend: MediaBackendPreference | undefined
  let force = false

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const takeVal = (): string | undefined => (i + 1 < tokens.length ? tokens[++i] : undefined)
    if (tok === '-a' || tok === '--aspect-ratio' || tok === '--ratio') {
      const v = takeVal()
      if (v === undefined) return { error: `missing value for ${tok}\n${IMAGE_USAGE}` }
      aspectRatio = v
    } else if (tok === '-n' || tok === '--name') {
      const v = takeVal()
      if (v === undefined) return { error: `missing value for ${tok}\n${IMAGE_USAGE}` }
      name = v
    } else if (tok === '-i' || tok === '--image' || tok === '--ref' || tok === '--reference') {
      const v = takeVal()
      if (v === undefined) return { error: `missing value for ${tok}\n${IMAGE_USAGE}` }
      refs.push(v)
    } else if (tok === '-o' || tok === '--out' || tok === '--output') {
      const v = takeVal()
      if (v === undefined) return { error: `missing value for ${tok}\n${IMAGE_USAGE}` }
      outPath = v
    } else if (tok === '--model') {
      const v = takeVal()
      if (v === undefined) return { error: `missing value for ${tok}\n${IMAGE_USAGE}` }
      model = v
    } else if (tok === '--effort') {
      const v = takeVal()
      if (v === undefined) return { error: `missing value for ${tok}\n${IMAGE_USAGE}` }
      effort = v
    } else if (tok === '--backend') {
      const v = takeVal()?.trim().toLowerCase()
      if (!v || (v !== 'auto' && !isMediaBackendId(v))) return { error: `unsupported backend "${v ?? ''}"\n${IMAGE_USAGE}` }
      backend = v
    } else if (tok === '--force') {
      force = true
    } else if (tok === '-p' || tok === '--prompt') {
      const v = takeVal()
      if (v === undefined) return { error: `missing value for ${tok}\n${IMAGE_USAGE}` }
      promptParts.push(v)
    } else {
      promptParts.push(tok)
    }
  }

  const prompt = promptParts.join(' ').trim()
  if (prompt === '') return { error: `Prompt is required.\n${IMAGE_USAGE}` }
  return {
    prompt,
    ...(name !== undefined ? { name } : {}),
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(refs.length > 0 ? { imagePaths: refs } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(backend !== undefined ? { backend } : {}),
    ...(force ? { force: true } : {}),
  }
}

function extractCommandImageRefs(ctx: CommandContext): ImageRefLike[] {
  const raw = (ctx.invocation as { attachments?: readonly unknown[] } | undefined)?.attachments
  if (!Array.isArray(raw) || raw.length === 0) return []
  const refs: ImageRefLike[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as { type?: unknown; attachment?: unknown; attachmentId?: unknown }
    if (obj.type !== undefined && obj.type !== 'image') continue
    const candidate = obj.attachment && typeof obj.attachment === 'object' ? obj.attachment : obj
    const ref = candidate as Partial<ImageRefLike>
    if (typeof ref.attachmentId === 'string' && ref.attachmentId !== '' && typeof ref.mediaType === 'string') {
      refs.push(ref as ImageRefLike)
    }
  }
  return refs
}

async function stageCommandImageAttachments(deps: CommandDeps, ctx: CommandContext): Promise<string[]> {
  const refs = extractCommandImageRefs(ctx)
  if (refs.length === 0) return []
  const cfg = deps.cfg()
  const dir = deps.mediaDir?.() || (cfg.mediaDir !== '' ? cfg.mediaDir : defaultMediaDir(stateDir()))
  const agentId = (ctx.invocation?.agent as { id?: unknown } | undefined)?.id
  const key = typeof agentId === 'string' && agentId.trim() !== ''
    ? agentId.trim().replace(/[^a-zA-Z0-9_-]+/g, '_')
    : 'cmd-image'
  const readImage: ImageReader = deps.readImage ? (r) => deps.readImage!(r) : async () => null
  const res = await stageImages({
    dir,
    key,
    images: refs,
    readImage,
    maxImages: cfg.mediaMaxImages,
    maxBytes: cfg.mediaMaxBytes,
  })
  return res.staged.map((s) => s.path)
}

export async function handleImage(deps: CommandDeps, ctx: CommandContext): Promise<CommandResult> {
  if (!deps.imageService) {
    return err('Image service is not initialized in this host.')
  }
  const parsed = parseImageCommandInput(ctx.raw || `${ctx.sub} ${ctx.arg}`.trim())
  if ('error' in parsed) return err(parsed.error)

  const baseCwd = resolveSessionWorkspace(deps, ctx) || process.cwd()
  const explicitPaths = parsed.imagePaths
    ? parsed.imagePaths.map((p) => (isAbsolute(p) ? p : resolve(baseCwd, p)))
    : []
  const attachedPaths = await stageCommandImageAttachments(deps, ctx)
  const mergedImagePaths = [...explicitPaths, ...attachedPaths]
  const resolvedReq: ImageRequest = {
    ...parsed,
    ...(mergedImagePaths.length > 0 ? { imagePaths: mergedImagePaths } : {}),
    ...(parsed.outPath && !isAbsolute(parsed.outPath)
      ? { outPath: resolve(baseCwd, parsed.outPath) }
      : {}),
  }

  const res = await deps.imageService().generate(resolvedReq, ctx.invocation?.signal)
  if (!res.ok) {
    return err(`Image generation failed (${res.code ?? 'AGY_ERROR'}): ${res.error ?? 'unknown error'}`)
  }
  return ok(formatImageResultMarkdown(res))
}
