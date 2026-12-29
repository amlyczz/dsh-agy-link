// /agy video | music | tts | research | media-jobs slash commands.
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { isAbsolute, resolve } from 'node:path'
import { stateDir } from '../../common/config.ts'
import {
  isMediaBackendId,
  type MediaBackendPreference,
  type MediaGenerationRequest,
  type ResearchRequest,
} from '../../common/media-capability-types.ts'
import { defaultMediaDir, stageImages, type ImageReader, type ImageRefLike } from '../media.ts'
import { formatMediaArtifactMarkdown } from '../media-tools.ts'
import { tokenizeImageArgs } from './image.ts'
import { err, ok, type CommandContext, type CommandDeps } from './command-context.ts'
import { resolveSessionWorkspace } from './slash-context.ts'

const USAGE: Readonly<Record<string, string>> = {
  video: 'Usage: `/agy video <prompt> [-a 16:9|9:16] [-d <seconds>] [--format video|gif] [-i <refImg>] [-o <outPath>] [--backend auto|gemini_app|gemini_api_key] [--wait]`',
  music: 'Usage: `/agy music <prompt> [--genre <genre>] [-d <seconds>] [--instrumental] [--format mp3|wav] [--prev <interactionId>] [-o <outPath>] [--backend auto|gemini_app|gemini_api_key] [--wait]`',
  tts: 'Usage: `/agy tts <text> [--voice <name>] [--style <style>] [-o <outPath>] [--backend gemini_api_key]`',
  research: 'Usage: `/agy research <query> [--depth standard|max] [-o <outPath>] [--backend auto|gemini_app|gemini_api_key] [--wait]`',
  'media-jobs': 'Usage: `/agy media-jobs [list | status <jobId> | cancel <jobId>]`',
}

function parseBackend(v: string): MediaBackendPreference | null {
  const clean = v.trim().toLowerCase()
  if (clean === 'auto') return 'auto'
  return isMediaBackendId(clean) ? clean : null
}

function extractAttachedImages(ctx: CommandContext): ImageRefLike[] {
  const raw = (ctx.invocation as { attachments?: readonly unknown[] } | undefined)?.attachments
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: ImageRefLike[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as { type?: unknown; attachment?: unknown }
    if (obj.type !== undefined && obj.type !== 'image') continue
    const cand = (obj.attachment && typeof obj.attachment === 'object' ? obj.attachment : obj) as Partial<ImageRefLike>
    if (typeof cand.attachmentId === 'string' && cand.attachmentId && typeof cand.mediaType === 'string') {
      out.push(cand as ImageRefLike)
    }
  }
  return out
}

async function stageAttachedImages(deps: CommandDeps, ctx: CommandContext): Promise<string[]> {
  const refs = extractAttachedImages(ctx)
  if (refs.length === 0) return []
  const cfg = deps.cfg()
  const dir = deps.mediaDir?.() || (cfg.mediaDir !== '' ? cfg.mediaDir : defaultMediaDir(stateDir()))
  const readImage: ImageReader = deps.readImage ? (r) => deps.readImage!(r) : async () => null
  const staged = await stageImages({ dir, key: 'cmd-media', images: refs, readImage, maxImages: cfg.mediaMaxImages, maxBytes: cfg.mediaMaxBytes })
  return staged.staged.map((s) => s.path)
}

export function parseMediaCommandTokens(
  sub: 'video' | 'music' | 'tts',
  raw: string,
): MediaGenerationRequest | { error: string } {
  const body = raw.trim().replace(new RegExp(`^(?:/agy\\s+)?${sub}\\s*`, 'i'), '').trim()
  if (!body) return { error: USAGE[sub]! }
  const tokens = tokenizeImageArgs(body)
  const promptParts: string[] = []
  const imagePaths: string[] = []
  const audioPaths: string[] = []
  let aspectRatio: string | undefined
  let durationSeconds: number | undefined
  let format: MediaGenerationRequest['format'] | undefined
  let genre: string | undefined
  let vocals: boolean | undefined
  let voice: string | undefined
  let style: string | undefined
  let previousInteractionId: string | undefined
  let outPath: string | undefined
  let model: string | undefined
  let backend: MediaBackendPreference | undefined
  let wait = false

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const next = (): string | undefined => (i + 1 < tokens.length ? tokens[++i] : undefined)
    if (tok === '-a' || tok === '--aspect-ratio' || tok === '--ratio') {
      const v = next()
      if (!v) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
      aspectRatio = v
    } else if (tok === '-d' || tok === '--duration') {
      const v = next()
      const n = v ? Number(v) : NaN
      if (!Number.isFinite(n) || n <= 0) return { error: `invalid duration for ${tok}\n${USAGE[sub]}` }
      durationSeconds = Math.round(n)
    } else if (tok === '--format') {
      const v = next()?.toLowerCase()
      if (v !== 'video' && v !== 'gif' && v !== 'mp3' && v !== 'wav') return { error: `unsupported format "${v ?? ''}"\n${USAGE[sub]}` }
      format = v
    } else if (tok === '--genre') {
      genre = next()
      if (!genre) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
    } else if (tok === '--instrumental' || tok === '--no-vocals') {
      vocals = false
    } else if (tok === '--vocals') {
      vocals = true
    } else if (tok === '--voice') {
      voice = next()
      if (!voice) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
    } else if (tok === '--style') {
      style = next()
      if (!style) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
    } else if (tok === '--prev' || tok === '--previous-interaction-id') {
      previousInteractionId = next()
      if (!previousInteractionId) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
    } else if (tok === '-i' || tok === '--image' || tok === '--ref') {
      const v = next()
      if (!v) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
      imagePaths.push(v)
    } else if (tok === '--audio') {
      const v = next()
      if (!v) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
      audioPaths.push(v)
    } else if (tok === '-o' || tok === '--out' || tok === '--output') {
      outPath = next()
      if (!outPath) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
    } else if (tok === '--model') {
      model = next()
      if (!model) return { error: `missing value for ${tok}\n${USAGE[sub]}` }
    } else if (tok === '--backend') {
      const v = next()
      const parsed = v ? parseBackend(v) : null
      if (!parsed) return { error: `unsupported backend "${v ?? ''}"\n${USAGE[sub]}` }
      backend = parsed
    } else if (tok === '--wait') {
      wait = true
    } else {
      promptParts.push(tok)
    }
  }
  const prompt = promptParts.join(' ').trim()
  if (!prompt) return { error: `Prompt is required.\n${USAGE[sub]}` }
  return {
    capability: sub,
    prompt,
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(durationSeconds ? { durationSeconds } : {}),
    ...(format ? { format } : {}),
    ...(genre ? { genre } : {}),
    ...(vocals !== undefined ? { vocals } : {}),
    ...(voice ? { voice } : {}),
    ...(style ? { style } : {}),
    ...(previousInteractionId ? { previousInteractionId } : {}),
    ...(imagePaths.length > 0 ? { imagePaths } : {}),
    ...(audioPaths.length > 0 ? { audioPaths } : {}),
    ...(outPath ? { outPath } : {}),
    ...(model ? { model } : {}),
    ...(backend ? { backend } : {}),
    ...(wait ? { wait: true } : {}),
  }
}

export function parseResearchCommandTokens(raw: string): ResearchRequest | { error: string } {
  const body = raw.trim().replace(/^(?:\/agy\s+)?research\s*/i, '').trim()
  if (!body) return { error: USAGE.research! }
  const tokens = tokenizeImageArgs(body)
  const parts: string[] = []
  let depth: 'standard' | 'max' | undefined
  let outPath: string | undefined
  let backend: MediaBackendPreference | undefined
  let wait = false

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const next = (): string | undefined => (i + 1 < tokens.length ? tokens[++i] : undefined)
    if (tok === '--depth') {
      const v = next()?.toLowerCase()
      if (v !== 'standard' && v !== 'max') return { error: `depth must be standard or max\n${USAGE.research}` }
      depth = v
    } else if (tok === '-o' || tok === '--out' || tok === '--output') {
      outPath = next()
      if (!outPath) return { error: `missing value for ${tok}\n${USAGE.research}` }
    } else if (tok === '--backend') {
      const v = next()
      const parsed = v ? parseBackend(v) : null
      if (!parsed) return { error: `unsupported backend "${v ?? ''}"\n${USAGE.research}` }
      backend = parsed
    } else if (tok === '--wait') {
      wait = true
    } else {
      parts.push(tok)
    }
  }
  const query = parts.join(' ').trim()
  if (!query) return { error: `Query is required.\n${USAGE.research}` }
  return {
    query,
    ...(depth ? { depth } : {}),
    ...(outPath ? { outPath } : {}),
    ...(backend ? { backend } : {}),
    ...(wait ? { wait: true } : {}),
  }
}

export async function handleMediaCommand(deps: CommandDeps, ctx: CommandContext): Promise<CommandResult> {
  const svc = deps.mediaService?.()
  if (!svc) return err('Media capability service is not initialized in this host.')
  const baseCwd = resolveSessionWorkspace(deps, ctx) || process.cwd()

  if (ctx.sub === 'media-jobs') {
    const action = (ctx.parts[1] ?? 'list').toLowerCase()
    const targetId = ctx.parts[2] ?? ''
    if (action === 'status' && targetId) {
      const res = await svc.getJobStatus(targetId, ctx.invocation?.signal)
      return res.ok ? ok(formatMediaArtifactMarkdown(res)) : err(res.error ?? 'Failed to fetch job status')
    }
    if (action === 'cancel' && targetId) {
      const res = svc.cancelJob(targetId)
      return res.ok ? ok(`Cancelled job \`${targetId}\`.`) : err(res.error ?? 'Failed to cancel job')
    }
    const jobs = svc.listJobs(15)
    if (jobs.length === 0) return ok('No recent media/research jobs.')
    const lines = jobs.map((j) =>
      `- \`${j.id}\` **${j.capability}** · \`${j.status}\` · \`${j.backend}\`${j.artifactPath ? ` · \`${j.artifactPath}\`` : ''}${j.error ? ` · ${j.error}` : ''}`,
    )
    return ok(['**Recent Media & Research Jobs**', ...lines].join('\n'))
  }

  if (ctx.sub === 'research') {
    const parsed = parseResearchCommandTokens(ctx.raw || `${ctx.sub} ${ctx.arg}`.trim())
    if ('error' in parsed) return err(parsed.error)
    const resolved: ResearchRequest = {
      ...parsed,
      ...(parsed.outPath && !isAbsolute(parsed.outPath) ? { outPath: resolve(baseCwd, parsed.outPath) } : {}),
    }
    const res = await svc.startResearch(resolved, ctx.invocation?.signal)
    return res.ok ? ok(formatMediaArtifactMarkdown(res)) : err(`Deep Research failed (${res.code ?? 'EXECUTION_FAILED'}): ${res.error ?? 'unknown error'}`)
  }

  const sub = ctx.sub as 'video' | 'music' | 'tts'
  const parsed = parseMediaCommandTokens(sub, ctx.raw || `${ctx.sub} ${ctx.arg}`.trim())
  if ('error' in parsed) return err(parsed.error)
  const explicitImgs = (parsed.imagePaths ?? []).map((p) => (isAbsolute(p) ? p : resolve(baseCwd, p)))
  const attachedImgs = sub === 'video' ? await stageAttachedImages(deps, ctx) : []
  const mergedImgs = [...explicitImgs, ...attachedImgs]
  const resolved: MediaGenerationRequest = {
    ...parsed,
    ...(mergedImgs.length > 0 ? { imagePaths: mergedImgs } : {}),
    ...(parsed.audioPaths ? { audioPaths: parsed.audioPaths.map((p) => (isAbsolute(p) ? p : resolve(baseCwd, p))) } : {}),
    ...(parsed.outPath && !isAbsolute(parsed.outPath) ? { outPath: resolve(baseCwd, parsed.outPath) } : {}),
  }
  const res = await svc.generateMedia(resolved, ctx.invocation?.signal)
  return res.ok ? ok(formatMediaArtifactMarkdown(res)) : err(`${sub} generation failed (${res.code ?? 'EXECUTION_FAILED'}): ${res.error ?? 'unknown error'}`)
}
