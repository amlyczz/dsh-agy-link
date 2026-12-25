// In-session DSH tools `agy_media` (video/music/tts) and `agy_research` (Deep Research).
// Intentionally NOT in INTERNAL_TOOL_NAMES (src/common/bridge-tools.ts) because their
// backends (`gemini_app`, `gemini_api_key`) never spawn `agy` — so Antigravity models
// can also invoke them safely via the reverse MCP bridge with zero recursion risk.

import { pathToFileURL } from 'node:url'
import { defineHostIndependentTool } from '../common/dsh-tool-host.ts'
import {
  isMediaBackendId,
  type MediaArtifactResult,
  type MediaBackendPreference,
  type MediaGenerationRequest,
  type ResearchRequest,
} from '../common/media-capability-types.ts'
import type { MediaCapabilityService } from '../features/media/index.ts'

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function parseBackendPref(raw: unknown): MediaBackendPreference | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim().toLowerCase()
  if (clean === 'auto') return 'auto'
  return isMediaBackendId(clean) ? clean : undefined
}

function parsePathCsv(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  return raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)
}

export function formatMediaArtifactMarkdown(res: MediaArtifactResult): string {
  if (!res.ok) {
    return `Failed (${res.code ?? 'EXECUTION_FAILED'}): ${res.error ?? 'unknown error'}`
  }
  if (res.status === 'running' || res.status === 'queued') {
    const tool = res.capability === 'deep_research' ? 'agy_research' : 'agy_media'
    return [
      `**${res.capability}** job started and is running in the background.`,
      '',
      `- **Job ID**: \`${res.jobId ?? 'unknown'}\``,
      ...(res.backend ? [`- **Backend**: \`${res.backend}\`${res.accountId ? ` (${res.accountId})` : ''}`] : []),
      ...(res.interactionId ? [`- **Interaction ID**: \`${res.interactionId}\``] : []),
      `- **Check status**: call \`${tool}\` with \`{ action: "status", jobId: "${res.jobId ?? ''}" }\` (or \`/agy media-jobs status ${res.jobId ?? ''}\`)`,
    ].join('\n')
  }

  const lines: string[] = []
  if (res.path) {
    const uri = pathToFileURL(res.path).href
    const label = res.path.split(/[/\\]/).pop() || res.capability
    if (res.capability === 'image') {
      lines.push(`![${label}](${uri})`)
    } else {
      lines.push(`[${label}](${uri})`)
    }
    lines.push('')
    lines.push(`- **Path**: \`${res.path}\``)
  }
  if (res.audioPath) {
    const audioUri = pathToFileURL(res.audioPath).href
    const audioLabel = res.audioPath.split(/[/\\]/).pop() || 'audio-overview'
    lines.push(`- **Audio Overview**: [${audioLabel}](${audioUri}) (\`${res.audioPath}\`)`)
  }
  const meta: string[] = []
  if (res.width && res.height) meta.push(`${res.width}×${res.height}`)
  if (res.mime) meta.push(res.mime)
  if (typeof res.bytes === 'number' && res.bytes > 0) meta.push(formatBytesShort(res.bytes))
  meta.push(`${(res.durationMs / 1000).toFixed(1)}s`)
  if (res.backend) meta.push(res.backend)
  if (res.model) meta.push(res.model)
  if (res.accountId) meta.push(`account: ${res.accountId}`)
  lines.push(`- **Info**: ${meta.join(' · ')}`)
  if (res.jobId) lines.push(`- **Job ID**: \`${res.jobId}\``)
  if (res.interactionId) lines.push(`- **Interaction ID**: \`${res.interactionId}\` (pass as \`previousInteractionId\` for multi-turn Lyria edits)`)

  if (res.capability === 'deep_research' && res.reportText) {
    const preview = res.reportText.length > 4_000
      ? `${res.reportText.slice(0, 4_000)}\n\n…*(truncated; full report saved at \`${res.path ?? ''}\`)*`
      : res.reportText
    lines.push('', '---', '', preview)
  }
  return lines.join('\n')
}

const MEDIA_TOOL_PARAMETERS = {
  action: { type: 'string', description: 'Action: "create" (default), "status", or "cancel".' },
  kind: { type: 'string', description: 'Media kind for action="create": "video", "music", or "tts".' },
  jobId: { type: 'string', description: 'Job ID for action="status" or action="cancel".' },
  prompt: { type: 'string', description: 'Generation prompt (or text to synthesize for kind="tts").' },
  name: { type: 'string', description: 'Optional output filename stem.' },
  aspectRatio: { type: 'string', description: 'Video aspect ratio ("16:9" or "9:16").' },
  durationSeconds: { type: 'number', description: 'Optional target duration in seconds.' },
  format: { type: 'string', description: 'Optional output format: "video" | "gif" (for video), or "mp3" | "wav" (for music).' },
  genre: { type: 'string', description: 'Optional music genre hint (kind="music").' },
  vocals: { type: 'boolean', description: 'Whether to include vocals in generated music (false = instrumental only).' },
  voice: { type: 'string', description: 'Optional prebuilt TTS voice name (kind="tts").' },
  style: { type: 'string', description: 'Optional TTS speaking style instruction (kind="tts").' },
  imagePaths: { type: 'string', description: 'Optional comma- or newline-separated local reference image path(s) for I2V.' },
  audioPaths: { type: 'string', description: 'Optional comma- or newline-separated local reference audio path(s) for Lyria conditioning.' },
  previousInteractionId: { type: 'string', description: 'Optional prior Lyria interactionId for stateful multi-turn track editing.' },
  outPath: { type: 'string', description: 'Optional destination file path or directory to copy the verified artifact into.' },
  model: { type: 'string', description: 'Optional model override (e.g. veo-3.0-generate-001, lyria-4, gemini-2.5-flash-preview-tts).' },
  backend: { type: 'string', description: 'Optional backend selector: "auto" (default), "gemini_app", or "gemini_api_key".' },
  wait: { type: 'boolean', description: 'If true, wait until completion instead of returning an async jobId after mediaSyncWaitMs.' },
} as const

function buildMediaToolRequest(args: Record<string, unknown>, kind: 'video' | 'music' | 'tts'): MediaGenerationRequest {
  const backend = parseBackendPref(args.backend)
  const imagePaths = parsePathCsv(args.imagePaths)
  const audioPaths = parsePathCsv(args.audioPaths)
  return {
    capability: kind,
    prompt: String(args.prompt ?? ''),
    ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
    ...(typeof args.aspectRatio === 'string' && args.aspectRatio.trim() ? { aspectRatio: args.aspectRatio.trim() } : {}),
    ...(typeof args.durationSeconds === 'number' && Number.isFinite(args.durationSeconds) ? { durationSeconds: args.durationSeconds } : {}),
    ...(args.format === 'video' || args.format === 'gif' || args.format === 'mp3' || args.format === 'wav' ? { format: args.format } : {}),
    ...(typeof args.genre === 'string' && args.genre.trim() ? { genre: args.genre.trim() } : {}),
    ...(typeof args.vocals === 'boolean' ? { vocals: args.vocals } : {}),
    ...(typeof args.voice === 'string' && args.voice.trim() ? { voice: args.voice.trim() } : {}),
    ...(typeof args.style === 'string' && args.style.trim() ? { style: args.style.trim() } : {}),
    ...(imagePaths.length > 0 ? { imagePaths } : {}),
    ...(audioPaths.length > 0 ? { audioPaths } : {}),
    ...(typeof args.previousInteractionId === 'string' && args.previousInteractionId.trim() ? { previousInteractionId: args.previousInteractionId.trim() } : {}),
    ...(typeof args.outPath === 'string' && args.outPath.trim() ? { outPath: args.outPath.trim() } : {}),
    ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
    ...(backend ? { backend } : {}),
    ...(typeof args.wait === 'boolean' ? { wait: args.wait } : {}),
  }
}

export function defineAgyMediaTool(deps: {
  mediaService: () => MediaCapabilityService
  log?: (msg: string) => void
}) {
  return defineHostIndependentTool({
    name: 'agy_media',
    description:
      'Generate video (Veo), music (Lyria), or speech (TTS) using configured Gemini App subscription accounts or authorized Gemini API Keys, with per-capability multi-account rotation and Cost-Gate billing protection. Long jobs return a durable jobId; use action="status" or action="cancel" to manage them.',
    parameters: MEDIA_TOOL_PARAMETERS,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    timeoutMs: 16 * 60_000,
    async execute(args, exec) {
      const svc = deps.mediaService()
      const action = typeof args.action === 'string' && args.action.trim() !== '' ? args.action.trim().toLowerCase() : 'create'
      if (action === 'status') {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) throw new Error('agy_media(status): jobId is required')
        const res = await svc.getJobStatus(args.jobId.trim(), exec.signal)
        if (!res.ok) throw new Error(`agy_media failed (${res.code ?? 'EXECUTION_FAILED'}): ${res.error ?? 'unknown error'}`)
        return formatMediaArtifactMarkdown(res)
      }
      if (action === 'cancel') {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) throw new Error('agy_media(cancel): jobId is required')
        const res = svc.cancelJob(args.jobId.trim())
        return `Cancelled media job \`${res.jobId ?? args.jobId}\` (${res.status}).`
      }
      const kind = typeof args.kind === 'string' ? args.kind.trim().toLowerCase() : ''
      if (kind !== 'video' && kind !== 'music' && kind !== 'tts') {
        throw new Error('agy_media(create): kind must be "video", "music", or "tts"')
      }
      const req = buildMediaToolRequest(args as Record<string, unknown>, kind)
      deps.log?.(`agy_media invoked: kind=${kind} backend=${req.backend ?? 'auto'}`)
      const res = await svc.generateMedia(req, exec.signal)
      if (!res.ok) {
        throw new Error(`agy_media failed (${res.code ?? 'EXECUTION_FAILED'}): ${res.error ?? 'unknown error'}`)
      }
      return formatMediaArtifactMarkdown(res)
    },
  })
}

export function defineAgyResearchTool(deps: {
  mediaService: () => MediaCapabilityService
  log?: (msg: string) => void
}) {
  return defineHostIndependentTool({
    name: 'agy_research',
    description:
      'Run Gemini Deep Research via Gemini App (Chat Mode) or authorized Gemini Interactions API Keys. Returns a durable jobId for long-running research reports or the verified Markdown report when complete.',
    parameters: {
      action: {
        type: 'string',
        description: 'Action: "start" (default), "status", or "cancel".',
      },
      jobId: {
        type: 'string',
        description: 'Job ID for action="status" or action="cancel".',
      },
      query: {
        type: 'string',
        description: 'Research topic or question (required for action="start").',
      },
      depth: {
        type: 'string',
        description: 'Optional depth hint: "standard" or "max".',
      },
      audioOverview: {
        type: 'boolean',
        description: 'Optional hint to request an Audio Overview when supported.',
      },
      outPath: {
        type: 'string',
        description: 'Optional destination path or directory for the Markdown report.',
      },
      backend: {
        type: 'string',
        description: 'Optional backend selector: "auto" (default), "gemini_app", or "gemini_api_key".',
      },
      wait: {
        type: 'boolean',
        description: 'If true, block until the report finishes instead of returning an async jobId.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    timeoutMs: 20 * 60_000,
    async execute(args, exec) {
      const svc = deps.mediaService()
      const action = typeof args.action === 'string' && args.action.trim() !== '' ? args.action.trim().toLowerCase() : 'start'
      if (action === 'status') {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) throw new Error('agy_research(status): jobId is required')
        const res = await svc.getJobStatus(args.jobId.trim(), exec.signal)
        if (!res.ok) throw new Error(`agy_research failed (${res.code ?? 'EXECUTION_FAILED'}): ${res.error ?? 'unknown error'}`)
        return formatMediaArtifactMarkdown(res)
      }
      if (action === 'cancel') {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) throw new Error('agy_research(cancel): jobId is required')
        const res = svc.cancelJob(args.jobId.trim())
        return `Cancelled research job \`${res.jobId ?? args.jobId}\` (${res.status}).`
      }
      const backend = parseBackendPref(args.backend)
      const req: ResearchRequest = {
        query: String(args.query ?? ''),
        ...(args.depth === 'standard' || args.depth === 'max' ? { depth: args.depth } : {}),
        ...(typeof args.audioOverview === 'boolean' ? { audioOverview: args.audioOverview } : {}),
        ...(typeof args.outPath === 'string' && args.outPath.trim() ? { outPath: args.outPath.trim() } : {}),
        ...(backend ? { backend } : {}),
        ...(typeof args.wait === 'boolean' ? { wait: args.wait } : {}),
      }
      deps.log?.(`agy_research invoked: backend=${backend ?? 'auto'}`)
      const res = await svc.startResearch(req, exec.signal)
      if (!res.ok) {
        throw new Error(`agy_research failed (${res.code ?? 'EXECUTION_FAILED'}): ${res.error ?? 'unknown error'}`)
      }
      return formatMediaArtifactMarkdown(res)
    },
  })
}
